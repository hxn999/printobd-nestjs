import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import { R2Service } from 'src/r2/r2.service';
import { DeviceIdentityService } from './device-identity.service';
import { CheckInDto } from './dto/check-in.dto';
import { CacheService } from 'src/lib/cache/cache.service';
import { CACHE_TTL_SECONDS } from 'src/lib/cache/cache.constants';
import {
  ACTION_HOLD,
  ACTION_NONE,
  ACTION_ROLLBACK,
  ACTION_UPDATE,
  ARTIFACT_URL_TTL_SECONDS,
  CHANNEL_NONE,
  PIN_HALT_THRESHOLD,
  REQUIRED_COMPONENTS,
} from './manifest.constants';
import type {
  Device,
  Release,
  ReleaseArtifact,
  ReleaseSignature,
} from 'src/generated/prisma/client';

/**
 * The manifest, shaped for `updater/manifest.go`.
 *
 * `min_supported_client` is a bare string, not nullable: Go unmarshals it into a
 * `string`, and a JSON `null` there is an error that fails the whole check-in.
 * `update_window` and `target` are pointers on that side and may be null.
 */
export interface Manifest {
  action: string;
  server_time: string;
  check_interval_s: number;
  kill_switch: boolean;
  min_supported_client: string;
  update_window: {
    tz: string;
    start: string;
    end: string;
    require_idle: boolean;
  } | null;
  target: {
    version: string;
    channel: string;
    released_at: string;
    artifacts: Record<
      string,
      { name: string; sha256: string; size: number; url: string }
    >;
    signature: { alg: string; key_id: string; value: string } | null;
  } | null;
}

type ReleaseWithArtifacts = Release & {
  artifacts: ReleaseArtifact[];
  signatures: ReleaseSignature[];
};

/**
 * A release as the manifest path needs it, and as it can be cached.
 *
 * Not the Prisma row, and that is not a stylistic preference: `size` is a
 * `bigint`, which makes `JSON.stringify` **throw**. Caching the raw row would
 * fail inside CacheService.wrap, get caught, fall through to the loader, and
 * return the right answer — so nothing would look broken while the cache
 * silently never populated and every check-in paid for a failed Redis round
 * trip on top of the query. `releasedAt` has the same shape of problem more
 * quietly: a Date comes back from JSON as a string.
 *
 * Both conversions already happened one layer down (`Number(artifact.size)`
 * and `releasedAt.toISOString()` in `presign`), so doing them in the loader
 * moves work out of the per-request path rather than adding any.
 */
type ReleaseView = {
  version: string;
  channel: string;
  releasedAt: string;
  rolloutPercent: number;
  deviceAllowlist: string[];
  sigAlg: string | null;
  sigKeyId: string | null;
  sigValue: string | null;
  artifacts: {
    component: string;
    arch: string;
    sha256: string;
    size: number;
    storageKey: string;
  }[];
  signatures: { arch: string; alg: string; keyId: string; value: string }[];
};

function toReleaseView(release: ReleaseWithArtifacts): ReleaseView {
  return {
    version: release.version,
    channel: release.channel,
    releasedAt: release.releasedAt.toISOString(),
    rolloutPercent: release.rolloutPercent,
    deviceAllowlist: release.deviceAllowlist,
    sigAlg: release.sigAlg,
    sigKeyId: release.sigKeyId,
    sigValue: release.sigValue,
    artifacts: release.artifacts.map((a) => ({
      component: a.component,
      arch: a.arch,
      sha256: a.sha256,
      // Safe: an artifact is a binary of tens of megabytes, orders of
      // magnitude inside what a double represents exactly.
      size: Number(a.size),
      storageKey: a.storageKey,
    })),
    signatures: (release.signatures ?? []).map((s) => ({
      arch: s.arch,
      alg: s.alg,
      keyId: s.keyId,
      value: s.value,
    })),
  };
}

@Injectable()
export class CheckInService {
  private readonly logger = new Logger(CheckInService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: DeviceIdentityService,
    private readonly r2Service: R2Service,
    private readonly cache: CacheService,
  ) {}

  async checkIn(userId: number, dto: CheckInDto): Promise<Manifest> {
    const device = await this.recordInventory(userId, dto);

    if (dto.pin) {
      await this.applyCircuitBreaker(dto.pin.blocked_version);
    }

    const control = await this.loadControl();
    const base = this.baseManifest(control);

    // A quarantined machine is told `hold`, not `none`. Both do nothing this
    // cycle, but they mean different things — `none` is "you are up to date"
    // and `hold` is "a decision about you is in flight" — and the device logs
    // which one it got.
    if (device.held) return { ...base, action: ACTION_HOLD };

    const action = await this.decide(device, dto, control);
    if (!action) return base;

    const url = await this.presign(action.release, device.arch ?? dto.arch);
    if (!url) return base;

    return { ...base, action: action.action, target: url };
  }

  /**
   * Record what the device says about itself, on every check-in, whether or not
   * an update is pending.
   *
   * This is the fleet inventory, and it is the answer to the first question
   * anyone asks when a machine misbehaves — a question that had no answer at
   * all before this endpoint existed.
   */
  private async recordInventory(
    userId: number,
    dto: CheckInDto,
  ): Promise<Device> {
    const device = await this.identity.resolve(userId, dto.device_id);

    return this.prisma.device.update({
      where: { id: device.id },
      data: {
        arch: dto.arch ?? device.arch,
        channel: dto.channel?.trim() || device.channel,
        clientVersion: dto.client_version ?? null,
        updaterVersion: dto.updater_version ?? null,
        clientState: dto.client_state ?? null,
        activeOrderId: dto.active_order_id ?? null,
        installedVersions: dto.installed_versions ?? [],
        pendingConfirm: dto.pending_confirm ?? false,
        pinnedVersion: dto.pin?.blocked_version ?? null,
        pinReason: dto.pin?.reason ?? null,
        uptimeS: dto.uptime_s ?? null,
        diskFreeBytes:
          dto.disk_free_bytes === undefined
            ? null
            : BigInt(dto.disk_free_bytes),
        lastCheckInAt: new Date(),
      },
    });
  }

  /**
   * Halt a rollout that devices are rolling themselves back from.
   *
   * Counts *distinct devices*, which is the only reason `deviceId` needs to
   * exist at all here: one machine crash-looping repeatedly is a broken
   * machine, three different machines refusing the same version is a broken
   * release. Parking the channel is enough — it stops the version being offered
   * to anyone new without touching the devices already running it, which is
   * what `rollbackTo` is for.
   */
  private async applyCircuitBreaker(blockedVersion: string): Promise<void> {
    const release = await this.prisma.release.findUnique({
      where: { version: blockedVersion },
      select: { version: true, channel: true },
    });
    if (!release || release.channel === CHANNEL_NONE) return;

    const distinctDevices = await this.prisma.device.findMany({
      where: { pinnedVersion: blockedVersion },
      select: { id: true },
      take: PIN_HALT_THRESHOLD,
    });
    if (distinctDevices.length < PIN_HALT_THRESHOLD) return;

    await this.prisma.release.update({
      where: { version: blockedVersion },
      data: { channel: CHANNEL_NONE, rolloutPercent: 0 },
    });
    // This is the invalidation that forces the release cache to be in Redis
    // rather than in process memory. The channel is parked from inside a
    // *check-in request*, on whichever instance that device happened to reach
    // — every other instance has to stop offering the version immediately, or
    // the halt only applies to a fraction of the fleet, which is exactly the
    // failure the circuit breaker exists to prevent.
    await this.cache.invalidate('release');

    this.logger.error(
      `ROLLOUT HALTED: ${distinctDevices.length} devices pinned ${blockedVersion}; ` +
        `channel parked to "${CHANNEL_NONE}". Devices already on it are unaffected — ` +
        `set FleetControl.rollbackTo to move them back.`,
    );
  }

  /**
   * The one global config row, read on every check-in in the fleet.
   *
   * Cached on a TTL alone, with no invalidation, because there is nothing to
   * hang one on: `FleetControl` has no HTTP writer anywhere in the app. It is
   * seeded by prisma/seed.ts and changed by hand in SQL, so a version bump
   * would have no call site and pretending otherwise would be worse than
   * being explicit about the staleness.
   *
   * 30s is safe even though this row holds `killSwitch` and `rollbackTo`, the
   * two levers someone reaches for at 3am. A device is told to sleep for
   * `checkIntervalS` — 900s by default — so a lever flipped just after a
   * check-in already takes up to 15 minutes to reach that machine. The cache
   * adds at most 30s on top of a 900s floor: a 3.3% increase in worst-case
   * time-to-effect, well inside the time it takes to open a SQL client. What
   * it buys is one fewer round trip per check-in per device, forever.
   *
   * Do not raise this to "reduce load" — the load is already gone at 30s, and
   * the only thing a longer TTL spends is emergency response time.
   */
  private async loadControl() {
    const control = await this.cache.wrap(
      { ns: 'fleet', id: 'control' },
      CACHE_TTL_SECONDS.fleetControl,
      () => this.prisma.fleetControl.findUnique({ where: { id: 1 } }),
    );

    // Seeded by prisma/seed.ts. The fallback exists so a check-in on an
    // unseeded database answers "nothing to do" instead of 500ing — a backend
    // problem must never be able to stop a machine printing. It stays outside
    // the cache deliberately: it is a correctness backstop, not a value, and
    // caching it would be caching the absence of configuration.
    return (
      control ?? {
        killSwitch: false,
        minSupportedClient: null,
        checkIntervalS: 900,
        rollbackTo: null,
        windowTz: null,
        windowStart: null,
        windowEnd: null,
        windowRequireIdle: true,
      }
    );
  }

  private baseManifest(
    control: Awaited<ReturnType<CheckInService['loadControl']>>,
  ): Manifest {
    return {
      action: ACTION_NONE,
      // Not decoration. These are Pi-class machines, most without a real-time
      // clock, so one that boots without a network can believe it is 1970. The
      // updater compares this against its own clock and ignores `update_window`
      // entirely if they disagree by more than five minutes.
      server_time: new Date().toISOString(),
      check_interval_s: control.checkIntervalS,
      kill_switch: control.killSwitch,
      min_supported_client: control.minSupportedClient ?? '',
      update_window:
        control.windowTz && control.windowStart && control.windowEnd
          ? {
              tz: control.windowTz,
              start: control.windowStart,
              end: control.windowEnd,
              require_idle: control.windowRequireIdle,
            }
          : null,
      target: null,
    };
  }

  /**
   * What this device should be told, in the order the checks have to happen.
   * Returns null for "nothing" — every early exit here is a device that keeps
   * printing on the version it already has.
   */
  private async decide(
    device: Device,
    dto: CheckInDto,
    control: Awaited<ReturnType<CheckInService['loadControl']>>,
  ): Promise<{ action: string; release: ReleaseView } | null> {
    if (control.killSwitch) return null;

    // The rollback path is checked before the update path so the undo button
    // wins over whatever the channel would otherwise offer. Only a version the
    // device already has on disk is a legitimate rollback target — sending it
    // to fetch an old build is a download, not an undo, and defeats the point
    // of the local version directory.
    if (control.rollbackTo) {
      if (!device.installedVersions.includes(control.rollbackTo)) return null;
      const release = await this.loadRelease(control.rollbackTo);
      return release ? { action: ACTION_ROLLBACK, release } : null;
    }

    // Never chain an update onto a base that has not proven itself. Doing so
    // destroys the only version the device could fall back to, which turns one
    // bad release into an unrecoverable machine.
    if (dto.pending_confirm) return null;

    const channel = dto.channel?.trim();
    if (!channel || channel === CHANNEL_NONE) return null;

    const candidate = await this.pickCandidate(device, channel);
    if (!candidate) return null;

    // Already running it. The device would refuse anyway (it will not reinstall
    // its own version) but answering `none` keeps the common case cheap and
    // stops a pointless presign on every check-in.
    if (candidate.version === dto.client_version) return null;
    if (candidate.version === device.pinnedVersion) return null;

    return { action: ACTION_UPDATE, release: candidate };
  }

  private async pickCandidate(
    device: Device,
    channel: string,
  ): Promise<ReleaseView | null> {
    // Cached per channel: a release is immutable once registered, and the few
    // fields that do move (`channel`, `rolloutPercent`, `deviceAllowlist`) are
    // changed only by ReleaseService.register/promote and by
    // applyCircuitBreaker — all of which bump this namespace.
    //
    // The null case is cached too. A channel with no release is a perfectly
    // normal steady state, and leaving it uncached would mean the devices on
    // it re-run this query on every single check-in.
    const release = await this.cache.wrap(
      { ns: 'release', id: `latest:${channel}` },
      CACHE_TTL_SECONDS.release,
      async () => {
        const rows = await this.prisma.release.findMany({
          where: { channel },
          include: { artifacts: true, signatures: true },
          orderBy: { releasedAt: 'desc' },
          take: 1,
        });
        return rows[0] ? toReleaseView(rows[0]) : null;
      },
    );

    if (!release) return null;

    if (release.deviceAllowlist.includes(device.deviceId)) return release;
    return this.inRollout(
      device.deviceId,
      release.version,
      release.rolloutPercent,
    )
      ? release
      : null;
  }

  /**
   * Deterministic rollout bucketing, byte-for-byte the scheme in
   * docs/update-api.md.
   *
   * Deterministic is the requirement, not uniformity: a device must stay on the
   * same side of the line as the percentage rises, so raising 10 -> 50 adds
   * machines rather than reshuffling which ones are exposed. Keeping it on the
   * server is the point — the rollout percentage is the knob you reach for at
   * 3am, and it has to move without deploying anything to a device.
   */
  private inRollout(
    deviceId: string,
    version: string,
    rolloutPercent: number,
  ): boolean {
    if (rolloutPercent <= 0) return false;
    if (rolloutPercent >= 100) return true;
    const digest = createHash('sha256')
      .update(`${deviceId}${version}`)
      .digest();
    return digest[0] % 100 < rolloutPercent;
  }

  private async loadRelease(version: string): Promise<ReleaseView | null> {
    return this.cache.wrap(
      { ns: 'release', id: `byVersion:${version}` },
      CACHE_TTL_SECONDS.release,
      async () => {
        const row = await this.prisma.release.findUnique({
          where: { version },
          include: { artifacts: true, signatures: true },
        });
        return row ? toReleaseView(row) : null;
      },
    );
  }

  /**
   * Turn a release into a target, minting a presigned URL per artifact.
   *
   * Returns null — i.e. "nothing to do" — rather than an error when the release
   * has no artifacts for this device's architecture. There is nothing the
   * device could do with that information, and a 500 here would be a check-in
   * failure, which is a strict no-op on the device anyway.
   *
   * The URLs are absolute, and that matters: the updater fetches an absolute
   * URL with no cookies and no headers at all, whereas a relative one is
   * fetched with its session attached. Handing a CDN the session cookie would
   * deposit a live credential in a third party's access logs.
   */
  private async presign(
    release: ReleaseView,
    arch: string | null | undefined,
  ): Promise<Manifest['target']> {
    if (!arch) return null;

    const forArch = release.artifacts.filter((a) => a.arch === arch);
    // Both components, always — the updater compares its own bytes against the
    // manifest to decide whether it must restart itself, and a half-populated
    // `artifacts` map fails validation on the device.
    const complete = REQUIRED_COMPONENTS.every((component) =>
      forArch.some((a) => a.component === component),
    );
    if (!complete) {
      this.logger.warn(
        `release ${release.version} has no complete artifact pair for arch ${arch}`,
      );
      return null;
    }

    const artifacts: NonNullable<Manifest['target']>['artifacts'] = {};
    for (const artifact of forArch) {
      artifacts[artifact.component] = {
        name: artifact.storageKey.split('/').pop() ?? artifact.component,
        sha256: artifact.sha256,
        // Number(), not the BigInt: JSON.stringify throws on a BigInt, and Go
        // reads this into an int64 it compares the downloaded length against.
        size: Number(artifact.size),
        url: await this.r2Service.getSignedDownloadUrl(
          artifact.storageKey,
          ARTIFACT_URL_TTL_SECONDS,
        ),
      };
    }

    return {
      version: release.version,
      channel: release.channel,
      // Already an ISO string on the view — the conversion moved into
      // toReleaseView so it happens once per cache fill, not once per request.
      released_at: release.releasedAt,
      artifacts,
      signature: this.signatureFor(release, arch),
    };
  }

  /**
   * The signature this device can actually check.
   *
   * Passed through verbatim from what CI registered, never computed here. The
   * private key lives only in CI, which is what makes this worth doing: a
   * compromised backend can withhold or downgrade a release, but it cannot mint
   * one.
   *
   * Per-arch, because a device rebuilds the signed string from the manifest it
   * is handed — the two artifacts above and nothing else. The release-wide
   * signature covered all four architectures in one string, so every device
   * rebuilt a shorter payload and verification failed everywhere, invisibly,
   * for every release ever cut.
   *
   * Releases registered before that was fixed have only the old signature, and
   * are still served it. It will not verify, but it never did, and serving
   * nothing instead would turn a warning into a refusal on any device running
   * with PRINTO_REQUIRE_SIGNATURE=1.
   */
  private signatureFor(
    release: ReleaseView,
    arch: string,
  ): NonNullable<Manifest['target']>['signature'] {
    const forArch = release.signatures?.find((s) => s.arch === arch);
    if (forArch) {
      return {
        alg: forArch.alg,
        key_id: forArch.keyId,
        value: forArch.value,
      };
    }
    if (release.sigAlg && release.sigValue) {
      return {
        alg: release.sigAlg,
        key_id: release.sigKeyId ?? '',
        value: release.sigValue,
      };
    }
    return null;
  }
}

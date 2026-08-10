import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import { R2Service } from 'src/r2/r2.service';
import { DeviceIdentityService } from './device-identity.service';
import { CheckInDto } from './dto/check-in.dto';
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

@Injectable()
export class CheckInService {
  private readonly logger = new Logger(CheckInService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: DeviceIdentityService,
    private readonly r2Service: R2Service,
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
    this.logger.error(
      `ROLLOUT HALTED: ${distinctDevices.length} devices pinned ${blockedVersion}; ` +
        `channel parked to "${CHANNEL_NONE}". Devices already on it are unaffected — ` +
        `set FleetControl.rollbackTo to move them back.`,
    );
  }

  private async loadControl() {
    // Seeded by prisma/seed.ts. The fallback exists so a check-in on an
    // unseeded database answers "nothing to do" instead of 500ing — a backend
    // problem must never be able to stop a machine printing.
    const control = await this.prisma.fleetControl.findUnique({
      where: { id: 1 },
    });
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
  ): Promise<{ action: string; release: ReleaseWithArtifacts } | null> {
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
  ): Promise<ReleaseWithArtifacts | null> {
    const releases = await this.prisma.release.findMany({
      where: { channel },
      include: { artifacts: true, signatures: true },
      orderBy: { releasedAt: 'desc' },
      take: 1,
    });
    const release = releases[0];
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

  private async loadRelease(
    version: string,
  ): Promise<ReleaseWithArtifacts | null> {
    return this.prisma.release.findUnique({
      where: { version },
      include: { artifacts: true, signatures: true },
    });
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
    release: ReleaseWithArtifacts,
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
      released_at: release.releasedAt.toISOString(),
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
    release: ReleaseWithArtifacts,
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

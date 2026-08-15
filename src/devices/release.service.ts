import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { PaginationQueryDto } from 'src/common/dto/pagination-query.dto';
import { CacheService } from 'src/lib/cache/cache.service';
import { RegisterReleaseDto } from './dto/register-release.dto';
import { PromoteReleaseDto } from './dto/promote-release.dto';
import {
  CHANNEL_NONE,
  REQUIRED_COMPONENTS,
  RELEASE_KEY_PREFIX,
} from './manifest.constants';

@Injectable()
export class ReleaseService {
  private readonly logger = new Logger(ReleaseService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheService,
  ) {}

  /**
   * Register a build. 201 on create, 409 if it already exists with different
   * bytes.
   *
   * A release is immutable once registered. Silently accepting a mutated one
   * would mean two devices reporting the "same" version are running different
   * code, which makes every subsequent bug report meaningless — you can no
   * longer answer "what is this machine running" even though the fleet
   * inventory says you can.
   *
   * Re-registering the *identical* release is not an error, because CI reruns
   * happen and failing them teaches people to force.
   */
  async register(dto: RegisterReleaseDto) {
    this.assertCompleteArchPairs(dto);
    this.assertKeysAreScoped(dto);

    this.assertSignedArchesExist(dto);

    const existing = await this.prisma.release.findUnique({
      where: { version: dto.version },
      include: { artifacts: true, signatures: true },
    });

    if (existing) {
      if (!this.sameArtifacts(existing.artifacts, dto)) {
        throw new ConflictException(
          `Release ${dto.version} is already registered with different artifacts`,
        );
      }
      // A release is its bytes *and* what vouches for them. Letting a
      // re-registration quietly swap the signatures while the digests match
      // would hand anyone who can reach this route a way to re-attest an
      // existing build.
      if (!this.sameSignatures(existing.signatures, dto)) {
        throw new ConflictException(
          `Release ${dto.version} is already registered with different signatures`,
        );
      }
      return {
        version: existing.version,
        channel: existing.channel,
        created: false,
      };
    }

    const created = await this.prisma.release.create({
      data: {
        version: dto.version,
        gitSha: dto.git_sha,
        // Registration always lands in the parking channel, whatever the body
        // asked for. CI must not be able to ship to the fleet.
        channel: CHANNEL_NONE,
        rolloutPercent: 0,
        // Legacy release-wide signature: stored if sent, never served in
        // preference to a per-arch one. See ReleaseSignature in the schema.
        sigAlg: dto.signature?.alg ?? null,
        sigKeyId: dto.signature?.key_id ?? null,
        sigValue: dto.signature?.value ?? null,
        artifacts: {
          create: dto.artifacts.map((a) => ({
            component: a.component,
            arch: a.arch,
            sha256: a.sha256,
            size: BigInt(a.size),
            storageKey: a.storage_key,
          })),
        },
        signatures: {
          create: (dto.signatures ?? []).map((s) => ({
            arch: s.arch,
            alg: s.alg,
            keyId: s.key_id,
            value: s.value,
          })),
        },
      },
    });

    // A registration lands in the parking channel, so it changes no device's
    // answer today — but `latest:none` is cached like any other channel, and
    // leaving it stale would make the new build invisible to the promotion
    // that follows moments later.
    await this.cache.invalidate('release');

    this.logger.log(
      `registered release ${created.version} (${dto.artifacts.length} artifacts, ` +
        `${dto.signatures?.length ?? 0} arch signatures), channel=${CHANNEL_NONE}`,
    );
    return {
      version: created.version,
      channel: created.channel,
      created: true,
    };
  }

  /**
   * List registered releases, newest first.
   *
   * The read side this module went without for its whole life: every promotion
   * decision was made against a version string somebody had to already know,
   * because nothing here could answer "what is registered, and what is each one
   * set to". Ordered by `releasedAt desc` deliberately — that is the same order
   * `CheckInService.pickCandidate` uses to decide which release in a channel is
   * the one devices actually get, so the top row of a channel in this list is
   * the row that is live.
   */
  async findAll(query: PaginationQueryDto) {
    const { page = 1, limit = 10 } = query;
    const skip = (page - 1) * limit;

    const [data, total] = await Promise.all([
      this.prisma.release.findMany({
        skip,
        take: limit,
        orderBy: { releasedAt: 'desc' },
        include: {
          artifacts: {
            select: {
              component: true,
              arch: true,
              sha256: true,
              size: true,
            },
          },
          signatures: { select: { arch: true } },
        },
      }),
      this.prisma.release.count(),
    ]);

    return {
      data: data.map((release) => ({
        version: release.version,
        gitSha: release.gitSha,
        channel: release.channel,
        rolloutPercent: release.rolloutPercent,
        deviceAllowlist: release.deviceAllowlist,
        releasedAt: release.releasedAt,
        artifacts: release.artifacts.map((artifact) => ({
          ...artifact,
          // `size` is a BigInt column, and JSON.stringify throws outright on
          // one — a serializer error, not a wrong number, so the whole response
          // would 500. Same conversion CheckInService does when it builds a
          // manifest.
          size: Number(artifact.size),
        })),
        signedArches: release.signatures.map((signature) => signature.arch),
      })),
      meta: {
        total,
        page,
        limit,
        lastPage: Math.ceil(total / limit),
      },
    };
  }

  /** Promote (or park) a release. The human half of shipping. */
  async promote(version: string, dto: PromoteReleaseDto) {
    const release = await this.prisma.release.findUnique({
      where: { version },
      select: { version: true },
    });
    if (!release) throw new NotFoundException(`Release ${version} not found`);

    const updated = await this.prisma.release.update({
      where: { version },
      data: {
        ...(dto.channel !== undefined ? { channel: dto.channel } : {}),
        ...(dto.rollout_percent !== undefined
          ? { rolloutPercent: dto.rollout_percent }
          : {}),
        ...(dto.device_allowlist !== undefined
          ? { deviceAllowlist: dto.device_allowlist }
          : {}),
      },
      select: {
        version: true,
        channel: true,
        rolloutPercent: true,
        deviceAllowlist: true,
      },
    });

    // The knob someone reaches for at 3am — raising a rollout, or parking a
    // channel to stop one. It has to take effect on the next check-in, not
    // when the TTL happens to lapse.
    await this.cache.invalidate('release');

    this.logger.warn(
      `release ${version} promoted: channel=${updated.channel} ` +
        `rollout=${updated.rolloutPercent}% allowlist=${updated.deviceAllowlist.length}`,
    );
    return updated;
  }

  /**
   * Both components for every architecture named, at registration time rather
   * than at check-in time.
   *
   * They ship as a matched pair: the updater compares its own bytes against the
   * manifest to decide whether it must restart itself, so a `client`-only
   * release fails validation on every device. Catching it here makes it a
   * failed CI step; catching it at check-in makes it a silent no-op across the
   * fleet.
   */
  private assertCompleteArchPairs(dto: RegisterReleaseDto): void {
    const byArch = new Map<string, Set<string>>();
    for (const artifact of dto.artifacts) {
      const set = byArch.get(artifact.arch) ?? new Set<string>();
      if (set.has(artifact.component)) {
        throw new BadRequestException(
          `Duplicate artifact for ${artifact.component}/${artifact.arch}`,
        );
      }
      set.add(artifact.component);
      byArch.set(artifact.arch, set);
    }

    for (const [arch, components] of byArch) {
      const missing = REQUIRED_COMPONENTS.filter((c) => !components.has(c));
      if (missing.length > 0) {
        throw new BadRequestException(
          `Architecture ${arch} is missing artifacts: ${missing.join(', ')}. ` +
            `client and updater ship as a matched pair.`,
        );
      }
    }
  }

  /**
   * Keys must sit under the release prefix.
   *
   * This endpoint takes an object key and later hands out a presigned URL for
   * it, so without this check a valid CI token could mint a download URL for
   * any object in the bucket — including every customer's uploaded documents.
   * That is the one genuinely dangerous thing about this route.
   */
  private assertKeysAreScoped(dto: RegisterReleaseDto): void {
    for (const artifact of dto.artifacts) {
      const key = artifact.storage_key;
      if (!key.startsWith(RELEASE_KEY_PREFIX) || key.includes('..')) {
        throw new BadRequestException(
          `storage_key must start with "${RELEASE_KEY_PREFIX}" and contain no "..": ${key}`,
        );
      }
    }
  }

  /**
   * A signature must name an architecture this release actually ships, and an
   * architecture must not be signed twice.
   *
   * Rejected at the door rather than stored, because a signature for an arch
   * that is not here is either a CI bug or a mismatched build, and both produce
   * a release that looks signed in the fleet view while some devices are served
   * nothing.
   */
  private assertSignedArchesExist(dto: RegisterReleaseDto): void {
    const signatures = dto.signatures ?? [];
    if (signatures.length === 0) return;

    const shipped = new Set(dto.artifacts.map((a) => a.arch));
    const seen = new Set<string>();

    for (const s of signatures) {
      if (!shipped.has(s.arch)) {
        throw new BadRequestException(
          `signature for arch ${s.arch}, which this release does not ship`,
        );
      }
      if (seen.has(s.arch)) {
        throw new BadRequestException(`two signatures for arch ${s.arch}`);
      }
      seen.add(s.arch);
    }
  }

  /** Same set of arches carrying the same detached signatures. */
  private sameSignatures(
    existing: { arch: string; alg: string; keyId: string; value: string }[],
    dto: RegisterReleaseDto,
  ): boolean {
    const incoming = dto.signatures ?? [];
    if (existing.length !== incoming.length) return false;

    const known = new Map(existing.map((s) => [s.arch, s] as const));
    return incoming.every((s) => {
      const match = known.get(s.arch);
      return (
        match !== undefined &&
        match.alg === s.alg &&
        match.keyId === s.key_id &&
        match.value === s.value
      );
    });
  }

  /** Same set of (component, arch) with the same digests and sizes. */
  private sameArtifacts(
    existing: {
      component: string;
      arch: string;
      sha256: string;
      size: bigint;
    }[],
    dto: RegisterReleaseDto,
  ): boolean {
    if (existing.length !== dto.artifacts.length) return false;

    const key = (component: string, arch: string) => `${component}/${arch}`;
    const known = new Map(
      existing.map((a) => [key(a.component, a.arch), a] as const),
    );

    return dto.artifacts.every((a) => {
      const match = known.get(key(a.component, a.arch));
      return (
        match !== undefined &&
        match.sha256 === a.sha256 &&
        match.size === BigInt(a.size)
      );
    });
  }
}

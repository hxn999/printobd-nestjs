import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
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

  constructor(private readonly prisma: PrismaService) {}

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

    const existing = await this.prisma.release.findUnique({
      where: { version: dto.version },
      include: { artifacts: true },
    });

    if (existing) {
      if (!this.sameArtifacts(existing.artifacts, dto)) {
        throw new ConflictException(
          `Release ${dto.version} is already registered with different artifacts`,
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
      },
    });

    this.logger.log(
      `registered release ${created.version} (${dto.artifacts.length} artifacts), channel=${CHANNEL_NONE}`,
    );
    return {
      version: created.version,
      channel: created.channel,
      created: true,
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

import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  ARCH_PATTERN,
  MAX_ARTIFACT_BYTES,
  SHA256_PATTERN,
  VERSION_PATTERN,
} from '../manifest.constants';

/**
 * `POST /api/devices/releases/` — called by CI, never by a device.
 *
 * Everything here is validated against the rules the *device* enforces in
 * `updater/manifest.go#Validate`, not merely against what Postgres will store.
 * A release that fails device validation is worse than a rejected one: it
 * registers cleanly, gets promoted, and then every machine silently refuses it
 * with no obvious cause. Failing at the door makes that a CI error instead.
 */
export class ReleaseArtifactDto {
  /** "client" | "updater". Both must be present for an arch to be servable. */
  @IsString()
  @MaxLength(32)
  component!: string;

  /** `GOOS-GOARCH`, with 32-bit arm rendered as `armv7`. */
  @IsString()
  @Matches(ARCH_PATTERN, { message: 'arch must look like "linux-arm64"' })
  @MaxLength(64)
  arch!: string;

  /** Lowercase hex. The device rejects an uppercase digest. */
  @Matches(SHA256_PATTERN, { message: 'sha256 must be 64 lowercase hex chars' })
  sha256!: string;

  /**
   * Byte-exact. The device rejects a download whose length differs from this
   * even when the digest matches, so an approximate value here bricks the
   * rollout rather than degrading it.
   */
  @IsInt()
  @Min(1)
  @Max(MAX_ARTIFACT_BYTES)
  size!: number;

  /** R2 object key. CI uploads the bytes itself; this server only presigns reads. */
  @IsString()
  @MaxLength(512)
  storage_key!: string;
}

export class ReleaseSignatureDto {
  @IsString()
  @MaxLength(32)
  alg!: string;

  @IsString()
  @MaxLength(64)
  key_id!: string;

  @IsString()
  @MaxLength(512)
  value!: string;
}

/**
 * One signature, covering exactly one architecture's two artifacts.
 *
 * Per-arch because that is the only thing a device can verify: it is served a
 * manifest holding its own architecture's `client` and `updater` and rebuilds
 * the signed string from exactly those. The release-wide signature this
 * replaces covered all four architectures at once, so a device rebuilt a
 * shorter, different payload and verification failed on every machine for
 * every release.
 */
export class ReleaseArchSignatureDto extends ReleaseSignatureDto {
  @IsString()
  @Matches(ARCH_PATTERN, { message: 'arch must look like "linux-arm64"' })
  @MaxLength(64)
  arch!: string;
}

export class RegisterReleaseDto {
  /**
   * Becomes a directory name on every device (`versions/<version>`), which is
   * why the character set is closed rather than merely "no slashes".
   */
  @Matches(VERSION_PATTERN, {
    message: 'version must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$',
  })
  version!: string;

  @IsString()
  @MaxLength(64)
  git_sha!: string;

  /**
   * Accepted and ignored: registration always lands in "none". Present so CI
   * can send the documented body verbatim without a 400 — the refusal to honour
   * it is the point, not a validation error.
   */
  @IsOptional()
  @IsString()
  @MaxLength(32)
  channel?: string;

  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(32)
  @ValidateNested({ each: true })
  @Type(() => ReleaseArtifactDto)
  artifacts!: ReleaseArtifactDto[];

  /**
   * Legacy release-wide signature. Accepted and stored so that re-registering
   * an old build, or rolling CI back, still works — but it is unverifiable by
   * construction and `signatures` is what devices are served when present.
   *
   * Never verified here: this server has no public key and must not have the
   * private one. That is the whole value of the scheme — a compromised backend
   * can withhold or downgrade a release, but it cannot mint one.
   */
  @IsOptional()
  @ValidateNested()
  @Type(() => ReleaseSignatureDto)
  signature?: ReleaseSignatureDto;

  /**
   * Detached ed25519 signatures, one per architecture, stored verbatim.
   *
   * Optional so the field can be present and correct well before enforcement is
   * switched on with `PRINTO_REQUIRE_SIGNATURE=1` on the devices.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(16)
  @ValidateNested({ each: true })
  @Type(() => ReleaseArchSignatureDto)
  signatures?: ReleaseArchSignatureDto[];
}

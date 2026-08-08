import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/**
 * `PATCH /api/devices/releases/:version` — promotion.
 *
 * A separate, deliberate act from registration, made by a person holding
 * `RELEASE_WRITE`. Building a release and deciding to deploy it are different
 * decisions made by different people at different times, and CI's token cannot
 * reach this route.
 */
export class PromoteReleaseDto {
  /**
   * The channel devices ask for, e.g. "beta" or "stable". Setting it back to
   * "none" is the manual equivalent of the automatic circuit breaker: it stops
   * the version being offered to anyone new, without touching machines already
   * running it.
   */
  @IsOptional()
  @IsString()
  @MaxLength(32)
  channel?: string;

  /**
   * Devices are bucketed deterministically, so raising this only ever *adds*
   * machines — a device stays on the same side of the line as the number rises
   * rather than being reshuffled into and out of the rollout.
   */
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  rollout_percent?: number;

  /**
   * Device ids that get the release regardless of the percentage. This is how
   * you watch one machine through a full update before exposing anyone else.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  @MaxLength(255, { each: true })
  device_allowlist?: string[];
}

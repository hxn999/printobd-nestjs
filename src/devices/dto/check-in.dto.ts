import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

/**
 * `POST /api/devices/checkin/` — mirrors `CheckInRequest` in
 * `updater/manifest.go`. snake_case for the same reason as the log batch: it is
 * a Go struct on the wire.
 *
 * This is also the fleet heartbeat. A device that has not checked in for more
 * than twice its `check_interval_s` is offline, and that is worth knowing
 * whether or not an update is pending — which is why every field here is
 * recorded even on the overwhelmingly common `action: "none"` path.
 */
export class DevicePinDto {
  @IsString()
  @MaxLength(64)
  blocked_version!: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  reason?: string;
}

export class CheckInDto {
  @IsString()
  @MaxLength(255)
  device_id!: string;

  /** `GOOS-GOARCH`, e.g. "linux-arm64". Taken as reported. */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  arch?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  channel?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  updater_version?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  client_version?: string;

  /**
   * starting | idle | busy | attention | draining | down | unknown.
   *
   * `unknown` means the updater could not read the client's status file. That
   * device cannot be updated and is worth surfacing, because it is also the
   * state a hung client produces.
   */
  @IsOptional()
  @IsString()
  @MaxLength(32)
  client_state?: string;

  @IsOptional()
  @IsInt()
  active_order_id?: number | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  installed_versions?: string[];

  /**
   * True while the installed version has not yet proven healthy. The server
   * must not offer a new target in this state — see CheckInService.
   */
  @IsOptional()
  @IsBoolean()
  pending_confirm?: boolean;

  /** Present only when the device rolled *itself* back. Feeds the circuit breaker. */
  @IsOptional()
  @ValidateNested()
  @Type(() => DevicePinDto)
  pin?: DevicePinDto;

  @IsOptional()
  @IsInt()
  @Min(0)
  uptime_s?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  disk_free_bytes?: number;
}

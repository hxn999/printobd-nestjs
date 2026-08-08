import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

/**
 * `POST /api/devices/logs/` — the batch shape the print client ships.
 *
 * Field names are snake_case because these mirror Go structs on the wire
 * (`internal/logspool/spool.go`), not because anything else in this API is.
 * Renaming a field here silently drops it from every device's logs, since
 * class-transformer would leave the property undefined rather than error.
 *
 * VALIDATION POLICY, WHICH DIFFERS FROM THE REST OF THE API: shape is checked
 * strictly, vocabulary is not. `level` and `component` are free strings even
 * though both have a documented set of values, because they are defined by a Go
 * binary that ships on its own schedule to machines that are hard to reach. An
 * unrecognised level must land in a row someone can read; rejecting the batch
 * would lose the very logs that explain why the new binary is behaving oddly.
 */
export class DeviceLogEventDto {
  /**
   * Monotonic per (device, source). Combined with those two it is the dedupe
   * key, which is what makes a re-sent batch a no-op instead of a duplicate.
   */
  @IsInt()
  @Min(0)
  seq!: number;

  /** Device clock, unix ms. Often wrong — stored alongside the receipt time. */
  @IsInt()
  @Min(0)
  ts_ms!: number;

  @IsString()
  @MaxLength(16)
  level!: string;

  @IsString()
  @MaxLength(64)
  component!: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  event?: string;

  /** Go sends an explicit `null` here rather than omitting it. */
  @IsOptional()
  @IsInt()
  order_id?: number | null;

  /**
   * Contains customer document names. The device truncates to 120 chars; the
   * service truncates again to the column width rather than rejecting, because
   * an over-long message is not worth losing a whole batch over.
   */
  @IsString()
  @MaxLength(4096)
  message!: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  version?: string;
}

export class DeviceLogBatchDto {
  @IsString()
  @MaxLength(255)
  device_id!: string;

  /** "client" | "updater" — the two binaries keep independent sequences. */
  @IsString()
  @MaxLength(32)
  source!: string;

  /**
   * How many records the device's spool overflowed and threw away since the
   * last batch. Recorded as an explicit gap marker, never silently ignored.
   */
  @IsOptional()
  @IsInt()
  @Min(0)
  dropped?: number;

  /**
   * `ArrayMaxSize` is a backstop only — the 1 MB body limit is the real bound,
   * and the device's own default batch is 200.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5000)
  @ValidateNested({ each: true })
  @Type(() => DeviceLogEventDto)
  events?: DeviceLogEventDto[];
}

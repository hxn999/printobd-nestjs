import { IsDateString, IsOptional, IsString, MaxLength } from 'class-validator';
import { MAX_LOG_TAIL_BYTES } from '../manifest.constants';

/**
 * `POST /api/devices/update-result/` — mirrors `Result` in
 * `updater/manifest.go`.
 *
 * The outcome of a failed update is the single most valuable thing this system
 * produces and the most likely to be lost to a flaky mobile link, so the device
 * queues these on disk and retries until acknowledged. That makes duplicates
 * the normal case, not an edge case: the handler is idempotent on
 * (device, attempt_id, component).
 */
export class UpdateResultDto {
  @IsString()
  @MaxLength(255)
  device_id!: string;

  /** Random hex, stable across retries of the same attempt. The idempotency key. */
  @IsString()
  @MaxLength(64)
  attempt_id!: string;

  /** "client" | "updater". Left free-form deliberately — see the log batch DTO. */
  @IsString()
  @MaxLength(32)
  component!: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  from_version?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  to_version?: string;

  /**
   * success | download_failed | checksum_failed | signature_failed |
   * insufficient_disk | smoke_failed | stop_timeout | swap_failed |
   * start_failed | crash_loop_rollback | rolled_back | deferred_busy |
   * deferred_window.
   *
   * Note the last two are the system working correctly — a machine mid-order
   * declining to update — and must be readable as distinct from failures, or
   * every busy machine looks broken.
   */
  @IsString()
  @MaxLength(64)
  result!: string;

  @IsOptional()
  @IsString()
  @MaxLength(4096)
  detail?: string;

  @IsDateString()
  started_at!: string;

  @IsDateString()
  finished_at!: string;

  /** The device caps this at 4 KiB; anything past the backstop is refused. */
  @IsOptional()
  @IsString()
  @MaxLength(MAX_LOG_TAIL_BYTES)
  log_tail?: string;
}

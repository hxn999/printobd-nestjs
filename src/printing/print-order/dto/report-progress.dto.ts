import { IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';

/**
 * `POST /api/print-order/:id/progress` — live telemetry from the machine doing
 * the printing.
 *
 * snake_case, matching what the print client already marshals in
 * `client/api.go#Progress`. Adopting the client's existing body means the only
 * change needed on the device is the URL it posts to.
 *
 * This is reported state, not a status transition. The order's own
 * `PrintOrderStatus` is untouched by it: that enum encodes payment gating, and
 * a `PRINTING` member would be a status an unpaid order could be walked into.
 * `POST /print-order/update-status` remains the only writer of the real status.
 */
export class ReportProgressDto {
  @IsString()
  @MaxLength(255)
  device_id!: string;

  /**
   * The client's own job state: CLAIMED | DOWNLOADING | PRINTING | BANNER |
   * DONE | FAILED | NEEDS_ATTENTION. Left as a free string for the same reason
   * the device log levels are — the vocabulary lives in a Go binary that ships
   * separately, and an unrecognised state is worth recording, not rejecting.
   */
  @IsString()
  @MaxLength(32)
  status!: string;

  /** Why the printer stopped, as CUPS reported it: OUT_OF_PAPER, PAPER_JAM, … */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  attention_reason?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  chunks_done?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  chunks_total?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  sheets_done?: number;
}

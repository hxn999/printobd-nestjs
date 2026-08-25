import { IsIn, IsInt, IsNotEmpty, IsOptional, Max, Min } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

/**
 * Record a paper refill.
 *
 * Relative on purpose. `PATCH /printer/:id` can set `storedPages` outright, but
 * that is a read-modify-write from the caller's point of view: a shop reads 40,
 * loads 500, and writes 540 — and if an order printed in between, the sheets it
 * took are silently put back. This endpoint adds, so the arithmetic happens in
 * the database and a concurrent deduction survives it.
 */
export class AddPrinterPaperDto {
  @ApiProperty({
    description: 'Sheets to add to the tray. Positive; this adds, never sets.',
    minimum: 1,
    maximum: 100000,
    example: 500,
  })
  @IsNotEmpty()
  @IsInt()
  // At least 1: adding zero is a no-op that reads as a successful refill, and
  // negatives would make this a back door for setting stock without the audit
  // trail of a PATCH. Removing paper from a tray is a correction, not a refill.
  @Min(1)
  // A ceiling so a fat-fingered extra digit is a 400 rather than a printer that
  // never runs out again.
  @Max(100000)
  addPages: number;

  @ApiProperty({
    description:
      'Which cassette was refilled. Omitted means cassette 1, so callers that ' +
      'predate per-cassette stock keep working unchanged.',
    enum: [1, 2],
    required: false,
    example: 1,
  })
  // Optional, defaulting to cassette 1 in the service rather than here: an
  // absent value and an explicit 1 must be indistinguishable, and a @Min/@Max
  // pair would let 0 through as "unset" on a client that marshals zero values.
  @IsOptional()
  @IsIn([1, 2])
  cassette?: number;
}

import { IsInt, IsIn, IsString, MaxLength, Min } from 'class-validator';

/**
 * `POST /api/printer/paper/consume` — one chunk's plain paper has physically
 * come out of a named cassette.
 *
 * Reported as each chunk finishes rather than once per order, which is what
 * lets stock fall while an order is still printing and therefore lets the next
 * chunk be routed to a different cassette than the last one.
 *
 * snake_case, as the Go client marshals it.
 */
export class ConsumePaperDto {
  @IsString()
  @MaxLength(255)
  device_id!: string;

  @IsInt()
  @Min(1)
  order_id!: number;

  /**
   * The client's own per-chunk idempotency key, e.g. `printo:208:1:1:1` — the
   * same string it already uses to reconcile a chunk against CUPS.
   *
   * This is the whole dedupe story. The client retries a report it could not
   * deliver, and a retry must not charge the cassette twice; the unique index
   * on (printerId, idemKey) is what guarantees that. Nothing here depends on
   * the request arriving once, in order, or on time.
   */
  @IsString()
  @MaxLength(255)
  idem_key!: string;

  /** Which cassette the sheets came out of. */
  @IsIn([1, 2])
  cassette!: number;

  /**
   * Sheets actually produced, as CUPS reported them
   * (`job-media-sheets-completed`).
   *
   * Zero is allowed and is not a no-op: a chunk that completed having produced
   * nothing is still worth recording, because the recorded key is what stops a
   * later retry deciding the chunk was never reported.
   */
  @IsInt()
  @Min(0)
  sheets!: number;
}

import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * `POST /api/devices/printer-state` — a machine reporting that it can, or
 * cannot, print.
 *
 * snake_case for the same reason as the other device DTOs: it is a Go struct on
 * the wire (`API.SetPrinterState` in `client/api.go`).
 *
 * This exists because a device cannot use `PATCH /printer/:id`. That route is
 * the only other writer of `Printer.state` and it requires `PRINTER_WRITE`,
 * while the printer account a machine logs in as deliberately holds no RBAC
 * permissions at all — so the fleet would 403 against it. Granting that
 * permission instead was considered and rejected: it would let any device
 * modify any printer by id, which is a much wider blast radius than letting a
 * machine speak about itself.
 */
export class PrinterStateDto {
  @IsString()
  @MaxLength(255)
  device_id!: string;

  /**
   * OFFLINE is deliberately not accepted here, and that omission is
   * load-bearing.
   *
   * DRAINING and OFFLINE both stop new orders. The difference is that OFFLINE
   * also withholds the queue a customer has already paid for, and
   * `PrintOrderService.cancel` refuses any order carrying a SUCCESS payment —
   * there is no refund path in this codebase — so a paid order on an OFFLINE
   * printer can be neither printed nor cancelled by anyone.
   *
   * A machine deciding on its own that it is broken must never be able to do
   * that to a customer. It drains, which stops the bleeding and keeps the
   * backlog, and the backlog prints itself the moment the fault clears. Taking
   * a printer genuinely out of service stays a human decision, made through the
   * route that requires a permission.
   */
  @IsIn(['ONLINE', 'DRAINING'])
  state!: 'ONLINE' | 'DRAINING';

  /** Why, for the audit line. Free text from the device; never interpreted. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;
}

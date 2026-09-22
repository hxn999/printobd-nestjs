import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CacheService } from '../lib/cache/cache.service';
import { DeviceIdentityService } from './device-identity.service';
import { PrinterStateDto } from './dto/printer-state.dto';

/**
 * A machine opening or closing its own shop.
 *
 * The print client runs a supervisor that notices when the printer cannot
 * print — a wedged ipp-usb bridge, a fault the hardware has latched — and tries
 * to fix it. While it does, no new customer should be able to pay for a print
 * that is not going to come out, and once it succeeds the shop should reopen
 * without anyone having to be told. This is how it says so.
 */
@Injectable()
export class PrinterStateService {
  private readonly logger = new Logger(PrinterStateService.name);

  constructor(
    private prisma: PrismaService,
    private cache: CacheService,
    private deviceIdentity: DeviceIdentityService,
  ) {}

  /**
   * Sets the state of the printer belonging to the calling account.
   *
   * Note what is *not* a parameter: which printer. It is resolved from the
   * authenticated user, so a device can only ever speak about its own machine.
   * `device_id` says which machine of that account is talking and is recorded,
   * never trusted to select a row.
   */
  async set(userId: number, dto: PrinterStateDto): Promise<void> {
    const printer = await this.deviceIdentity.resolvePrinterIdentity(userId);

    if (printer.state === dto.state) {
      // The client re-asserts its state after a restart, so this is the normal
      // case rather than an anomaly. Skipping the write also skips the cache
      // invalidation below, which is the expensive half.
      return;
    }

    await this.prisma.printer.update({
      where: { id: printer.id },
      data: { state: dto.state },
    });

    // Required, not tidy-up. `resolvePrinterIdentity` caches `state` for 60s
    // and is what the shop queue reads on every poll, so without this a machine
    // that has just drained would keep being offered work — and a machine that
    // has just recovered would keep being refused it — for up to a minute.
    // PrinterService.update invalidates here for exactly the same reason.
    await this.cache.invalidate('printer');

    this.logger.warn(
      `printer ${printer.id} -> ${dto.state} by device ${dto.device_id}` +
        (dto.reason ? ` (${dto.reason})` : ''),
    );
  }
}

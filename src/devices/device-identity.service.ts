import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { CacheService } from 'src/lib/cache/cache.service';
import { CACHE_TTL_SECONDS } from 'src/lib/cache/cache.constants';
import type { Device } from 'src/generated/prisma/client';

/**
 * The stable half of a Printer row — everything a caller needs to know *which*
 * printer this is, and nothing that changes while it prints.
 */
export type PrinterIdentity = {
  id: number;
  connectedUserId: number | null;
  state: string;
};

/**
 * Resolves "which machine is this" — and, more importantly, bounds what that
 * answer is allowed to decide.
 *
 * THE ONE RULE: `deviceId` is a reported attribute, not a credential.
 *
 * It arrives in the request body, derived on the device from `/etc/machine-id`
 * (see `installer.sh#resolve_device_id`), and anyone who can reach these routes
 * can send any string they like. So it never authenticates and never
 * authorises. The tenant comes from the verified JWT, exactly as
 * `PrintOrderService.findPrinterOrders` and `FileProcessService.isPrinterForFile`
 * already do; `deviceId` only ever narrows *within* the printer the caller has
 * already proven they are. The worst a forged one can do is file logs under a
 * sibling machine of the same shop.
 *
 * Registration is trust-on-first-use: there is no enrolment step, and the first
 * check-in creates the row. That is a deliberate trade for a fleet that is
 * installed by a shell script on machines nobody will revisit — and it is safe
 * precisely because of the rule above. If per-device tokens are ever issued
 * (`Authorization: Device <token>`), this is where they hang, and the composite
 * key below is already the right shape for it.
 */
@Injectable()
export class DeviceIdentityService {
  private readonly logger = new Logger(DeviceIdentityService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheService,
  ) {}

  /**
   * The printer this user operates. Same lookup, same 404 text, as the two
   * existing printer-facing endpoints — a user with no printer attached is not
   * a device operator, and saying so consistently keeps the client's error
   * handling uniform.
   */
  async resolvePrinterId(userId: number): Promise<number> {
    return (await this.resolvePrinterIdentity(userId)).id;
  }

  /**
   * The same lookup, with the two other fields its callers need.
   *
   * This is the single hottest incidental query in the app: it runs on every
   * check-in, every log flush, every update-result post, and on every poll of
   * the shop queue. Nothing about the answer changes between those calls, so
   * it is cached for 60s and invalidated by PrinterService on create/update/
   * remove — the only writers of the fields below.
   *
   * `storedPlainPages`/`storedBannerPages` are deliberately absent and must
   * stay absent. They live on this same row but are decremented inside the
   * status transaction in PrintOrderService.updateStatuses, so a cached copy
   * would be wrong within seconds — and, worse, would invite a future caller to
   * trust it. The paper counts have exactly one correct source and it is not
   * this method.
   */
  async resolvePrinterIdentity(userId: number): Promise<PrinterIdentity> {
    const printer = await this.cache.wrap(
      { ns: 'printer', id: `byUser:${userId}` },
      CACHE_TTL_SECONDS.printerIdentity,
      () =>
        this.prisma.printer.findUnique({
          where: { connectedUserId: userId },
          select: { id: true, connectedUserId: true, state: true },
        }),
    );

    // Cached as a null, not as a miss — a user with no printer is a stable
    // fact, and re-querying it on every request would defeat the point.
    if (!printer) {
      throw new NotFoundException('No printer connected to this user');
    }

    return printer;
  }

  /**
   * The device row for this (authenticated printer, reported id), creating it
   * on first contact.
   *
   * The unique is composite, not global, on purpose. Cloned SD-card images
   * share an `/etc/machine-id` — a documented, observed hazard — so a global
   * unique would let one shop's clone collide with another's and interleave two
   * machines' version state. Scoped, the worst case stays inside a single
   * account, where it is also detectable.
   */
  async resolve(userId: number, deviceId: string): Promise<Device> {
    const printerId = await this.resolvePrinterId(userId);
    const trimmed = deviceId.trim();

    if (!trimmed) {
      // The installer refuses to produce an empty id, so this means a
      // hand-edited .env. Bucketing every such machine into one row would be
      // worse than refusing.
      throw new NotFoundException('device_id is required');
    }

    return this.prisma.device.upsert({
      where: { printerId_deviceId: { printerId, deviceId: trimmed } },
      update: {},
      create: { printerId, deviceId: trimmed },
    });
  }
}

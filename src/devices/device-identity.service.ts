import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import type { Device } from 'src/generated/prisma/client';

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

  constructor(private readonly prisma: PrismaService) {}

  /**
   * The printer this user operates. Same lookup, same 404 text, as the two
   * existing printer-facing endpoints — a user with no printer attached is not
   * a device operator, and saying so consistently keeps the client's error
   * handling uniform.
   */
  async resolvePrinterId(userId: number): Promise<number> {
    const printer = await this.prisma.printer.findUnique({
      where: { connectedUserId: userId },
      select: { id: true },
    });

    if (!printer) {
      throw new NotFoundException('No printer connected to this user');
    }

    return printer.id;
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

import { Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { PaginationQueryDto } from 'src/common/dto/pagination-query.dto';

/**
 * Reading the fleet.
 *
 * Every check-in has been recording what each machine runs — version, channel,
 * architecture, disk, when it last called home — since the module was written,
 * and until this service none of it was reachable over HTTP. Answering "which
 * machines do I have, and what are they running" meant opening a SQL client.
 *
 * The immediate consumer is the release dashboard's device allowlist: the
 * allowlist stores `Device.deviceId` strings (`Release.deviceAllowlist`, checked
 * in CheckInService.pickCandidate), so something has to be able to list the
 * candidates before a person can pick one. Typing a machine-id from memory is
 * not a selector.
 */
@Injectable()
export class DeviceInventoryService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The whole fleet, most recently seen first, NOT scoped to any one printer
   * account.
   *
   * That is deliberate and is the reason this sits behind `RELEASE_READ` rather
   * than the ordinary device auth: the caller is a release manager choosing
   * which machine gets a canary build, and a machine they cannot see is a
   * machine they cannot canary. Scoping this per-tenant would leave the
   * allowlist feature with nothing to offer.
   *
   * `deviceId` is the field that matters to callers — the reported
   * `/etc/machine-id`, which is what an allowlist entry has to be. `id` is
   * included too, but nothing outside the database should be keyed on it.
   */
  async findAll(query: PaginationQueryDto) {
    const { page = 1, limit = 10 } = query;
    const skip = (page - 1) * limit;

    const [data, total] = await Promise.all([
      this.prisma.device.findMany({
        skip,
        take: limit,
        // Nulls last is not available on this ordering, so a device that has
        // never checked in sorts to the end on its own — which is where it
        // belongs in a picker.
        orderBy: { lastCheckInAt: 'desc' },
        include: { printer: { select: { name: true } } },
      }),
      this.prisma.device.count(),
    ]);

    return {
      data: data.map((device) => ({
        id: device.id,
        deviceId: device.deviceId,
        printerId: device.printerId,
        printerName: device.printer.name,
        arch: device.arch,
        channel: device.channel,
        clientVersion: device.clientVersion,
        updaterVersion: device.updaterVersion,
        clientState: device.clientState,
        installedVersions: device.installedVersions,
        pendingConfirm: device.pendingConfirm,
        pinnedVersion: device.pinnedVersion,
        pinReason: device.pinReason,
        held: device.held,
        uptimeS: device.uptimeS,
        // BigInt, and JSON.stringify throws on one rather than rounding it —
        // the whole response would 500. See the column's own comment in
        // schema.prisma, which says exactly this.
        diskFreeBytes:
          device.diskFreeBytes === null ? null : Number(device.diskFreeBytes),
        lastCheckInAt: device.lastCheckInAt,
        firstSeenAt: device.firstSeenAt,
      })),
      meta: {
        total,
        page,
        limit,
        lastPage: Math.ceil(total / limit),
      },
    };
  }
}

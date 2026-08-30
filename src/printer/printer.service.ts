import {
  Injectable,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { CreatePrinterDto } from './dto/create-printer.dto';
import { ConsumePaperDto } from './dto/consume-paper.dto';
import { UpdatePrinterDto } from './dto/update-printer.dto';
import { AddPrinterPaperDto } from './dto/add-printer-paper.dto';
import { AddPrinterBannerPaperDto } from './dto/add-printer-banner-paper.dto';
import { PrismaService } from '../prisma/prisma.service';
import { CacheService } from '../lib/cache/cache.service';
import { DeviceIdentityService } from '../devices/device-identity.service';

@Injectable()
export class PrinterService {
  constructor(
    private prisma: PrismaService,
    private cache: CacheService,
    private deviceIdentity: DeviceIdentityService,
  ) {}

  async create(createPrinterDto: CreatePrinterDto) {
    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const ppExists = await tx.printingPoint.findUnique({
          where: { id: createPrinterDto.printingPointId },
        });
        if (!ppExists) {
          throw new NotFoundException(
            `Printing Point with ID ${createPrinterDto.printingPointId} not found`,
          );
        }

        if (createPrinterDto.connectedUserId) {
          const userExists = await tx.user.findUnique({
            where: { id: createPrinterDto.connectedUserId },
          });
          if (!userExists) {
            throw new NotFoundException(
              `User with ID ${createPrinterDto.connectedUserId} not found`,
            );
          }
        }

        return await tx.printer.create({
          data: createPrinterDto,
        });
      });

      // A new printer can claim a `connectedUserId` whose "no printer for this
      // user" answer is already cached as a null.
      await this.cache.invalidate('printer');

      return created;
    } catch (e) {
      if (e.code === 'P2002') {
        throw new ConflictException(`Printer unique constraint violation`);
      }
      throw e;
    }
  }

  async findAll() {
    return this.prisma.printer.findMany({
      include: {
        printingPoint: true,
        connectedUser: {
          select: { id: true, email: true, fullName: true },
        },
      },
    });
  }

  async findOne(id: number) {
    const printer = await this.prisma.printer.findUnique({
      where: { id },
      include: {
        printingPoint: true,
        connectedUser: {
          select: { id: true, email: true, fullName: true },
        },
      },
    });
    if (!printer) {
      throw new NotFoundException(`Printer with ID ${id} not found`);
    }
    return printer;
  }

  async update(id: number, updatePrinterDto: UpdatePrinterDto) {
    const printer = await this.findOne(id);

    try {
      const updated = await this.prisma.$transaction(async (tx) => {
        if (updatePrinterDto.printingPointId) {
          const ppExists = await tx.printingPoint.findUnique({
            where: { id: updatePrinterDto.printingPointId },
          });
          if (!ppExists) {
            throw new NotFoundException(
              `Printing Point with ID ${updatePrinterDto.printingPointId} not found`,
            );
          }
        }

        if (updatePrinterDto.connectedUserId) {
          const userExists = await tx.user.findUnique({
            where: { id: updatePrinterDto.connectedUserId },
          });
          if (!userExists) {
            throw new NotFoundException(
              `User with ID ${updatePrinterDto.connectedUserId} not found`,
            );
          }
        }

        return await tx.printer.update({
          where: { id: printer.id },
          data: updatePrinterDto,
        });
      });

      // `state` and `connectedUserId` are both cached by
      // DeviceIdentityService.resolvePrinterIdentity, and this is the only
      // route that changes either. Taking a machine OFFLINE has to stop its
      // queue on the next poll, not 60 seconds later.
      await this.cache.invalidate('printer');

      return updated;
    } catch (e) {
      if (e.code === 'P2002') {
        throw new ConflictException(
          `Printer unique constraint violation (printingPointId or connectedUserId)`,
        );
      }
      throw e;
    }
  }

  /**
   * Record a plain-paper refill: `storedPlainPages += addPages`.
   *
   * The increment is done by the database, not by reading the row and writing
   * a sum back. An order reaching PRINTED decrements the same column, and the
   * two must be able to interleave — a read-modify-write here would hand back
   * the sheets that order just consumed.
   *
   * No transaction: this is a single atomic statement, and `update` on a
   * missing id already raises P2025.
   */
  async addPaper(id: number, dto: AddPrinterPaperDto) {
    // Absent means cassette 1, so a caller written before per-cassette stock
    // keeps refilling the tray the client prefers, exactly as it used to.
    const cassette = dto.cassette ?? 1;

    try {
      return await this.prisma.printer.update({
        where: { id },
        data: {
          [cassette === 2 ? 'storedPlainPagesC2' : 'storedPlainPagesC1']: {
            increment: dto.addPages,
          },
          // The legacy flat pool is still written this release. deploy.ps1
          // rolls the image back but never the database, so the previous
          // release's code has to find a stock number it recognises if this
          // one is rolled back under it.
          storedPlainPages: { increment: dto.addPages },
        },
      });
    } catch (e) {
      if (e.code === 'P2025') {
        throw new NotFoundException(`Printer with ID ${id} not found`);
      }
      throw e;
    }
  }

  /**
   * Which cassette the print client should pull its next chunk from.
   *
   * Asked once per chunk, not once per order, which is the whole point: an
   * order that starts on cassette 1 and empties it switches to cassette 2 at
   * the next chunk boundary rather than jamming half-printed.
   *
   * The stock is read fresh and deliberately NOT through
   * `DeviceIdentityService.resolvePrinterIdentity`'s cache — that method's own
   * doc comment forbids caching paper counts, because they move inside the
   * consumption transaction and a cached copy is wrong within seconds.
   *
   * Raw stored counts are compared, with no allowance for work already
   * accepted but not yet printed. That allowance belongs to
   * `assertPaperAvailable`, which decides whether an order is taken at all;
   * subtracting it here as well would hold the answer constant for the whole
   * of an order and defeat the per-chunk question being asked.
   */
  async nextPaperTray(userId: number, deviceId: string) {
    const device = await this.deviceIdentity.resolve(userId, deviceId);

    const printer = await this.prisma.printer.findUnique({
      where: { id: device.printerId },
      select: {
        storedPlainPagesC1: true,
        storedPlainPagesC2: true,
        minPlainPageThresholdC1: true,
      },
    });

    if (!printer) {
      throw new NotFoundException('No printer connected to this user');
    }

    // Cassette 2 is only an answer when it actually holds paper.
    //
    // Crossing the threshold on cassette 1 used to send the client to cassette
    // 2 unconditionally, including on a shop whose machine has one cassette and
    // therefore a permanent `storedPlainPagesC2` of zero. That is worse than
    // staying put: naming a tray costs the printer the freedom to feed from
    // anywhere else, so the client would pin a source that has no paper — and
    // on single-cassette hardware, one that does not exist — where before it
    // would simply have kept printing from the tray that did.
    //
    // Staying on cassette 1 past its threshold is deliberate. The threshold is
    // a hand-over point, not a refusal: `assertPaperAvailable` is what declines
    // work the machine cannot do, and it runs long before either count reaches
    // zero. Better to keep pulling from a low cassette and let the printer say
    // when it is genuinely empty than to route to one we know is.
    const c1AboveThreshold =
      printer.storedPlainPagesC1 > printer.minPlainPageThresholdC1;
    const useC1 = c1AboveThreshold || printer.storedPlainPagesC2 <= 0;

    return {
      tray: useC1 ? 'cassette-1' : 'cassette-2',
      cassette_1_sheets: printer.storedPlainPagesC1,
      cassette_2_sheets: printer.storedPlainPagesC2,
    };
  }

  /**
   * Record that one chunk's sheets have come out of a named cassette.
   *
   * Idempotent on `(printerId, idem_key)`. The client retries a report it
   * could not deliver — the paper is already spent by then, so dropping the
   * report would overstate stock forever, and applying it twice would
   * understate it. Inserting the key first and treating the unique violation
   * as success is what makes the retry safe; note the insert and the
   * decrements share one transaction, so a crash between them cannot leave a
   * key recorded against paper that was never deducted.
   */
  async consumePaper(userId: number, dto: ConsumePaperDto) {
    const device = await this.deviceIdentity.resolve(userId, dto.device_id);

    // Scoped by printerId, so one shop cannot report consumption against
    // another's order even with a valid session and a guessed id.
    const order = await this.prisma.printOrder.findFirst({
      where: { id: dto.order_id, printerId: device.printerId },
      select: { id: true },
    });

    if (!order) {
      throw new NotFoundException(`Order ${dto.order_id} not found`);
    }

    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.printerPaperConsumption.create({
          data: {
            printerId: device.printerId,
            printOrderId: order.id,
            idemKey: dto.idem_key,
            cassette: dto.cassette,
            sheets: dto.sheets,
          },
        });

        await tx.printer.update({
          where: { id: device.printerId },
          data: {
            [dto.cassette === 2 ? 'storedPlainPagesC2' : 'storedPlainPagesC1']:
              { decrement: dto.sheets },
            // Legacy flat pool, still written for rollback safety. See
            // addPaper.
            storedPlainPages: { decrement: dto.sheets },
          },
        });

        await tx.printOrder.update({
          where: { id: order.id },
          data: { plainSheetsConsumed: { increment: dto.sheets } },
        });
      });
    } catch (e) {
      // Already recorded. The paper was deducted the first time this key
      // arrived, so this is a success, not a conflict.
      if (e.code === 'P2002') {
        return { success: true, duplicate: true };
      }
      throw e;
    }

    return { success: true, duplicate: false };
  }

  /**
   * Record a blue banner paper refill: `storedBannerPages += addPages`.
   * Mirrors `addPaper` exactly, against the independent banner pool.
   */
  async addBannerPaper(id: number, dto: AddPrinterBannerPaperDto) {
    try {
      return await this.prisma.printer.update({
        where: { id },
        data: { storedBannerPages: { increment: dto.addPages } },
      });
    } catch (e) {
      if (e.code === 'P2025') {
        throw new NotFoundException(`Printer with ID ${id} not found`);
      }
      throw e;
    }
  }

  async remove(id: number) {
    await this.findOne(id);
    const deleted = await this.prisma.printer.delete({
      where: { id },
    });

    await this.cache.invalidate('printer');

    return deleted;
  }
}

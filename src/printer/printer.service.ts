import {
  Injectable,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { CreatePrinterDto } from './dto/create-printer.dto';
import { UpdatePrinterDto } from './dto/update-printer.dto';
import { AddPrinterPaperDto } from './dto/add-printer-paper.dto';
import { AddPrinterBannerPaperDto } from './dto/add-printer-banner-paper.dto';
import { PrismaService } from '../prisma/prisma.service';
import { CacheService } from '../lib/cache/cache.service';

@Injectable()
export class PrinterService {
  constructor(
    private prisma: PrismaService,
    private cache: CacheService,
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
    try {
      return await this.prisma.printer.update({
        where: { id },
        data: { storedPlainPages: { increment: dto.addPages } },
      });
    } catch (e) {
      if (e.code === 'P2025') {
        throw new NotFoundException(`Printer with ID ${id} not found`);
      }
      throw e;
    }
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

import {
  Injectable,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { CreatePrinterDto } from './dto/create-printer.dto';
import { UpdatePrinterDto } from './dto/update-printer.dto';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class PrinterService {
  constructor(private prisma: PrismaService) {}

  async create(createPrinterDto: CreatePrinterDto) {
    try {
      return await this.prisma.$transaction(async (tx) => {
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
      return await this.prisma.$transaction(async (tx) => {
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
    } catch (e) {
      if (e.code === 'P2002') {
        throw new ConflictException(
          `Printer unique constraint violation (printingPointId or connectedUserId)`,
        );
      }
      throw e;
    }
  }

  async remove(id: number) {
    await this.findOne(id);
    return this.prisma.printer.delete({
      where: { id },
    });
  }
}

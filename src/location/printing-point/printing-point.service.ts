import {
  Injectable,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { CreatePrintingPointDto } from './dto/create-printing-point.dto';
import { UpdatePrintingPointDto } from './dto/update-printing-point.dto';
import { PrismaService } from '../../prisma/prisma.service';

@Injectable()
export class PrintingPointService {
  constructor(private prisma: PrismaService) {}

  async create(createPrintingPointDto: CreatePrintingPointDto) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const varsityExists = await tx.varsity.findUnique({
          where: { id: createPrintingPointDto.varsityId },
        });
        if (!varsityExists) {
          throw new NotFoundException(
            `Varsity with ID ${createPrintingPointDto.varsityId} not found`,
          );
        }

        return await tx.printingPoint.create({
          data: createPrintingPointDto,
        });
      });
    } catch (e) {
      if (e.code === 'P2002') {
        throw new ConflictException(
          `Printing Point with name ${createPrintingPointDto.name} already exists`,
        );
      }
      throw e;
    }
  }

  async findAll() {
    return this.prisma.printingPoint.findMany({
      include: {
        varsity: true,
        printer: true,
      },
    });
  }

  async findOne(id: number) {
    const pp = await this.prisma.printingPoint.findUnique({
      where: { id },
      include: {
        varsity: true,
        printer: true,
      },
    });
    if (!pp) {
      throw new NotFoundException(`Printing Point with ID ${id} not found`);
    }
    return pp;
  }

  async update(id: number, updatePrintingPointDto: UpdatePrintingPointDto) {
    const printingPoint = await this.findOne(id);

    try {
      return await this.prisma.$transaction(async (tx) => {
        if (updatePrintingPointDto.varsityId) {
          const varsityExists = await tx.varsity.findUnique({
            where: { id: updatePrintingPointDto.varsityId },
          });
          if (!varsityExists) {
            throw new NotFoundException(
              `Varsity with ID ${updatePrintingPointDto.varsityId} not found`,
            );
          }
        }

        return await tx.printingPoint.update({
          where: { id: printingPoint.id },
          data: updatePrintingPointDto,
        });
      });
    } catch (e) {
      if (e.code === 'P2002') {
        throw new ConflictException(
          `Printing Point with name ${updatePrintingPointDto.name} already exists`,
        );
      }
      throw e;
    }
  }

  async remove(id: number) {
    await this.findOne(id);
    return this.prisma.printingPoint.delete({
      where: { id },
    });
  }
}

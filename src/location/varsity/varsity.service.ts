import {
  Injectable,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { CreateVarsityDto } from './dto/create-varsity.dto';
import { UpdateVarsityDto } from './dto/update-varsity.dto';
import { PrismaService } from '../../prisma/prisma.service';

@Injectable()
export class VarsityService {
  constructor(private prisma: PrismaService) {}

  async create(createVarsityDto: CreateVarsityDto) {
    try {
      return await this.prisma.varsity.create({
        data: createVarsityDto,
      });
    } catch (e) {
      if (e.code === 'P2002') {
        throw new ConflictException(
          `Varsity with name ${createVarsityDto.name} already exists`,
        );
      }
      throw e;
    }
  }

  async findAll() {
    return this.prisma.varsity.findMany({
      include: {
        printingPoints: {
          include: {
            printer: true,
          },
        },
      },
    });
  }

  async findOne(id: number) {
    const varsity = await this.prisma.varsity.findUnique({
      where: { id },
      include: {
        printingPoints: true,
      },
    });
    if (!varsity) {
      throw new NotFoundException(`Varsity with ID ${id} not found`);
    }
    return varsity;
  }

  async update(id: number, updateVarsityDto: UpdateVarsityDto) {
    await this.findOne(id); // Ensure it exists

    if (updateVarsityDto.name) {
      const existing = await this.prisma.varsity.findFirst({
        where: { name: updateVarsityDto.name, id: { not: id } },
      });
      if (existing) {
        throw new ConflictException(
          `Varsity with name ${updateVarsityDto.name} already exists`,
        );
      }
    }

    return this.prisma.varsity.update({
      where: { id },
      data: updateVarsityDto,
    });
  }

  async remove(id: number) {
    await this.findOne(id);
    return this.prisma.varsity.delete({
      where: { id },
    });
  }
}

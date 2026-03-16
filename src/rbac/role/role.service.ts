import { Injectable, NotFoundException } from '@nestjs/common';
import { CreateRoleDto } from './dto/create-role.dto';
import { UpdateRoleDto } from './dto/update-role.dto';
import { PrismaService } from '../../prisma/prisma.service';

@Injectable()
export class RoleService {
  constructor(private prisma: PrismaService) {}

  async create(createRoleDto: CreateRoleDto) {
    return this.prisma.role.create({
      data: createRoleDto,
    });
  }

  async findAll() {
    return this.prisma.role.findMany();
  }

  async findOne(name: string) {
    const role = await this.prisma.role.findUnique({
      where: { name },
    });
    if (!role) {
      throw new NotFoundException(`Role with name ${name} not found`);
    }
    return role;
  }

  async update(name: string, updateRoleDto: UpdateRoleDto) {
    const role = await this.findOne(name);
    return this.prisma.role.update({
      where: { name: role.name },
      data: updateRoleDto,
    });
  }

  async remove(name: string) {
    const role = await this.findOne(name);
    return this.prisma.role.delete({
      where: { name: role.name },
    });
  }
}

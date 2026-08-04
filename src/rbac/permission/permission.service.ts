import {
  Injectable,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import { CreatePermissionDto } from './dto/create-permission.dto';
import { UpdatePermissionDto } from './dto/update-permission.dto';
import { PrismaService } from '../../prisma/prisma.service';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import { PermissionsCacheService } from '../permissions-cache.service';

@Injectable()
export class PermissionService {
  constructor(
    private prisma: PrismaService,
    private permissionsCacheService: PermissionsCacheService,
  ) {}

  async create(createPermissionDto: CreatePermissionDto) {
    try {
      return await this.prisma.permission.create({
        data: createPermissionDto,
      });
    } catch (e) {
      if (e.code === 'P2002') {
        throw new ConflictException(
          `Permission with code ${createPermissionDto.code} already exists`,
        );
      }
      throw e;
    }
  }

  async findAll(query: PaginationQueryDto) {
    const { page = 1, limit = 10 } = query;
    const skip = (page - 1) * limit;

    const [data, total] = await Promise.all([
      this.prisma.permission.findMany({
        skip,
        take: limit,
        orderBy: { code: 'asc' },
      }),
      this.prisma.permission.count(),
    ]);

    return {
      data,
      meta: {
        total,
        page,
        limit,
        lastPage: Math.ceil(total / limit),
      },
    };
  }

  async findOne(id: number) {
    const permission = await this.prisma.permission.findUnique({
      where: { id },
    });
    if (!permission) {
      throw new NotFoundException(`Permission with ID ${id} not found`);
    }
    return permission;
  }

  async update(id: number, updatePermissionDto: UpdatePermissionDto) {
    const permission = await this.findOne(id);
    const updated = await this.prisma.permission.update({
      where: { id: permission.id },
      data: updatePermissionDto,
    });

    // `code` is the literal string RequirePermissionGuard compares against —
    // a rename must not be served from a stale cache entry, unlike misk-bd's
    // equivalent (which doesn't invalidate here at all).
    await this.permissionsCacheService.invalidateAll();

    return updated;
  }

  async remove(id: number) {
    const permission = await this.findOne(id);
    const removed = await this.prisma.permission.delete({
      where: { id: permission.id },
    });

    // Cascades RolePermission rows, shrinking every holding role's set.
    await this.permissionsCacheService.invalidateAll();

    return removed;
  }
}

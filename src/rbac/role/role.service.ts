import {
  Injectable,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import { CreateRoleDto } from './dto/create-role.dto';
import { UpdateRoleDto } from './dto/update-role.dto';
import { PrismaService } from '../../prisma/prisma.service';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import { PermissionsCacheService } from '../permissions-cache.service';

@Injectable()
export class RoleService {
  constructor(
    private prisma: PrismaService,
    private permissionsCacheService: PermissionsCacheService,
  ) {}

  async create(createRoleDto: CreateRoleDto) {
    const { permissionIds, ...roleData } = createRoleDto;

    try {
      return await this.prisma.$transaction(async (tx) => {
        const role = await tx.role.create({
          data: roleData,
        });

        if (permissionIds?.length) {
          await tx.rolePermission.createMany({
            data: permissionIds.map((id) => ({
              roleId: role.name,
              permissionId: id,
            })),
            skipDuplicates: true,
          });
        }

        const newRole = await tx.role.findUnique({
          where: { name: role.name },
          include: {
            permissions: {
              include: {
                permission: true,
              },
            },
          },
        });

        if (newRole) {
          return {
            ...newRole,
            permissions: newRole.permissions.map((rp) => rp.permission),
          };
        }
        return newRole;
      });
    } catch (e) {
      if (e.code === 'P2002') {
        throw new ConflictException(
          `Role with name ${roleData.name} or code ${roleData.code} already exists`,
        );
      }
      throw e;
    }
  }

  async findAll(query: PaginationQueryDto) {
    const { page = 1, limit = 10 } = query;
    const skip = (page - 1) * limit;

    const [data, total] = await Promise.all([
      this.prisma.role.findMany({
        skip,
        take: limit,
        orderBy: { name: 'asc' },
        include: {
          permissions: {
            include: {
              permission: true,
            },
          },
        },
      }),
      this.prisma.role.count(),
    ]);

    return {
      data: data.map((role) => ({
        ...role,
        permissions: role.permissions.map((rp) => rp.permission),
      })),
      meta: {
        total,
        page,
        limit,
        lastPage: Math.ceil(total / limit),
      },
    };
  }

  async findOne(name: string) {
    const role = await this.prisma.role.findUnique({
      where: { name },
      include: {
        permissions: {
          include: {
            permission: true,
          },
        },
      },
    });
    if (!role) {
      throw new NotFoundException(`Role with name ${name} not found`);
    }
    return {
      ...role,
      permissions: role.permissions.map((rp) => rp.permission),
    };
  }

  async update(name: string, updateRoleDto: UpdateRoleDto) {
    const { permissionIds, ...roleData } = updateRoleDto;
    const role = await this.findOne(name); // Ensures role exists

    try {
      const updated = await this.prisma.$transaction(async (tx) => {
        const updatedRole = await tx.role.update({
          where: { name: role.name },
          data: roleData,
        });

        if (permissionIds !== undefined) {
          // Delete existing permissions for the role
          await tx.rolePermission.deleteMany({
            where: { roleId: role.name },
          });

          // Insert new permissions if provided
          if (permissionIds.length > 0) {
            await tx.rolePermission.createMany({
              data: permissionIds.map((id) => ({
                roleId: updatedRole.name, // use updated name
                permissionId: id,
              })),
              skipDuplicates: true,
            });
          }
        }

        const fullRole = await tx.role.findUnique({
          where: { name: updatedRole.name },
          include: {
            permissions: {
              include: {
                permission: true,
              },
            },
          },
        });

        if (fullRole) {
          return {
            ...fullRole,
            permissions: fullRole.permissions.map((rp) => rp.permission),
          };
        }
        return fullRole;
      });

      // The role's permission set changed — every member's cached
      // permissions are stale until the next TTL expiry unless bumped now.
      if (permissionIds !== undefined) {
        await this.permissionsCacheService.invalidateAll();
      }

      return updated;
    } catch (e) {
      if (e.code === 'P2002') {
        throw new ConflictException(
          `Role with name ${roleData.name || role.name} or code ${roleData.code || role.code} already exists`,
        );
      }
      throw e;
    }
  }

  async remove(name: string) {
    const role = await this.findOne(name);
    const removed = await this.prisma.role.delete({
      where: { name: role.name },
    });

    // Deleting a role cascades UserRole/RolePermission rows, which can
    // change what every former member of that role sees.
    await this.permissionsCacheService.invalidateAll();

    return removed;
  }
}

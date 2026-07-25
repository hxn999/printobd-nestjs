import {
  Injectable,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { UserQueryDto } from './dto/user-query.dto';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from 'src/generated/prisma/client';
import * as bcrypt from 'bcrypt';

@Injectable()
export class UserService {
  constructor(private prisma: PrismaService) {}

  async create(createUserDto: CreateUserDto) {
    const { roleIds, ...userData } = createUserDto;

    const hashedPassword = await bcrypt.hash(userData.password, 10);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            ...userData,
            password: hashedPassword,
          },
        });

        if (roleIds?.length) {
          await tx.userRole.createMany({
            data: roleIds.map((id) => ({
              userId: user.id,
              roleId: id,
            })),
            skipDuplicates: true,
          });
        }

        return tx.user.findUnique({
          where: { id: user.id },
          include: {
            roles: true,
          },
        });
      });
    } catch (e) {
      if (e.code === 'P2002') {
        throw new ConflictException('Email already exists');
      }
      throw e;
    }
  }

  async findAll(query: UserQueryDto) {
    const { page = 1, limit = 10, email, fullName, isActive } = query;
    const skip = (page - 1) * limit;

    const where: Prisma.UserWhereInput = {};

    if (email) {
      where.email = { contains: email, mode: 'insensitive' };
    }
    if (fullName) {
      where.fullName = { contains: fullName, mode: 'insensitive' };
    }
    if (isActive !== undefined) {
      where.isActive = isActive;
    }

    const [data, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.user.count({ where }),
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
    const user = await this.prisma.user.findUnique({
      where: { id },
      include: {
        roles: {
          include: {
            role: true,
          },
        },
      },
    });
    if (!user) {
      throw new NotFoundException(`User with ID ${id} not found`);
    }
    return {
      ...user,
      roles: user.roles.map((ur) => ur.role),
    };
  }

  async findByEmail(email: string) {
    return this.prisma.user.findUnique({
      where: { email },
      include: {
        roles: {
          include: {
            role: {
              include: {
                permissions: {
                  include: {
                    permission: true,
                  },
                },
              },
            },
          },
        },
      },
    });
  }

  async getUserPermissions(userId: number): Promise<string[]> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        roles: {
          include: {
            role: {
              include: {
                permissions: {
                  include: {
                    permission: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!user) return [];

    const permissions = new Set<string>();
    user.roles.forEach((ur) => {
      ur.role.permissions.forEach((rp) => {
        permissions.add(rp.permission.code);
      });
    });

    return Array.from(permissions);
  }

  async update(id: number, updateUserDto: UpdateUserDto) {
    const { roleIds, ...userData } = updateUserDto;
    const user = await this.findOne(id); // Ensures user exists

    if (userData.password) {
      userData.password = await bcrypt.hash(userData.password, 10);
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        const updatedUser = await tx.user.update({
          where: { id: user.id },
          data: userData,
        });

        if (roleIds !== undefined) {
          // Delete existing roles for the user
          await tx.userRole.deleteMany({
            where: { userId: user.id },
          });

          // Insert new roles if provided
          if (roleIds.length > 0) {
            await tx.userRole.createMany({
              data: roleIds.map((roleId) => ({
                userId: user.id,
                roleId,
              })),
              skipDuplicates: true,
            });
          }
        }

        return tx.user.findUnique({
          where: { id: user.id },
          include: {
            roles: true,
          },
        });
      });
    } catch (e) {
      if (e.code === 'P2002') {
        throw new ConflictException('Email already exists');
      }
      throw e;
    }
  }

  async remove(id: number) {
    const user = await this.findOne(id);
    return this.prisma.user.delete({
      where: { id: user.id },
    });
  }
}

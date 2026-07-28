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

  /**
   * The only two callers of the password hash: login (auth.service.ts) needs
   * it to `bcrypt.compare` against, so this one explicitly opts back into it
   * against the global omit (#18) rather than the hash silently vanishing
   * and breaking auth.
   */
  async findByEmail(email: string) {
    return this.prisma.user.findUnique({
      where: { email },
      omit: { password: false },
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

  /**
   * change-password's other consumer of the hash. Deliberately separate from
   * `findOne`, which is also what `GET /user/:id` returns straight to the
   * client — the split is what stops the password hash and the
   * client-facing read from ever being the same query again (#18).
   */
  async findOneWithPassword(id: number) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      omit: { password: false },
    });
    if (!user) {
      throw new NotFoundException(`User with ID ${id} not found`);
    }
    return user;
  }

  /**
   * #26: after `LOCKOUT_THRESHOLD` consecutive bad passwords, lock the
   * account for `LOCKOUT_MINUTES` rather than letting a brute force run
   * unbounded. Only ever called for an account that already exists — an
   * unknown email has no row to track attempts on.
   */
  static readonly LOCKOUT_THRESHOLD = 5;
  static readonly LOCKOUT_MINUTES = 15;

  async recordFailedLogin(userId: number): Promise<void> {
    const user = await this.prisma.user.update({
      where: { id: userId },
      data: { failedLoginAttempts: { increment: 1 } },
    });

    if (user.failedLoginAttempts >= UserService.LOCKOUT_THRESHOLD) {
      await this.prisma.user.update({
        where: { id: userId },
        data: {
          lockedUntil: new Date(Date.now() + UserService.LOCKOUT_MINUTES * 60 * 1000),
        },
      });
    }
  }

  async resetFailedLogins(userId: number): Promise<void> {
    await this.prisma.user.update({
      where: { id: userId },
      data: { failedLoginAttempts: 0, lockedUntil: null },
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

  /**
   * #31: `UpdateUserDto` no longer carries `password`/`isActive` — those go
   * through `adminResetPassword`/`updateStatus`, so there is no deactivation
   * edge to detect here any more (see `updateStatus`).
   */
  async update(id: number, updateUserDto: UpdateUserDto) {
    const { roleIds, ...userData } = updateUserDto;
    const user = await this.findOne(id); // Ensures user exists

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

  /**
   * #31: the only path that may flip `isActive` — separated from the general
   * PATCH so activation/deactivation is a deliberate, logged action rather
   * than one field among an arbitrary edit.
   */
  async updateStatus(id: number, isActive: boolean) {
    const user = await this.findOne(id);
    const isDeactivating = isActive === false && user.isActive !== false;

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.user.update({
        where: { id },
        data: { isActive },
      });

      if (isDeactivating) {
        await tx.refreshToken.updateMany({
          where: { userId: id, revoked: false },
          data: { revoked: true },
        });
      }

      return updated;
    });
  }

  /** Sets an already-hashed password. Used by self-service change/reset (auth.service.ts) and admin reset below. */
  async setPasswordHash(id: number, hashedPassword: string) {
    return this.prisma.user.update({
      where: { id },
      data: { password: hashedPassword },
    });
  }

  /** #31: admin-initiated password reset — its own endpoint, not a `password` field on the general PATCH. */
  async adminResetPassword(id: number, newPassword: string) {
    await this.findOne(id); // Ensures user exists
    const hashed = await bcrypt.hash(newPassword, 10);
    return this.setPasswordHash(id, hashed);
  }

  async remove(id: number) {
    const user = await this.findOne(id);
    return this.prisma.user.delete({
      where: { id: user.id },
    });
  }
}

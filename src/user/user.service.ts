import {
  forwardRef,
  Inject,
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
import { PermissionsCacheService } from '../rbac/permissions-cache.service';

@Injectable()
export class UserService {
  constructor(
    private prisma: PrismaService,
    @Inject(forwardRef(() => PermissionsCacheService))
    private permissionsCacheService: PermissionsCacheService,
  ) {}

  async create(createUserDto: CreateUserDto) {
    const { roleIds, ...userData } = createUserDto;

    const hashedPassword = await bcrypt.hash(userData.password, 10);

    try {
      const created = await this.prisma.$transaction(async (tx) => {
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

      if (roleIds?.length) {
        await this.permissionsCacheService.invalidateAll();
      }

      return created;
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

  /** Google Sign-In lookup by the verified ID token's `sub` claim. */
  async findByGoogleId(googleId: string) {
    return this.prisma.user.findUnique({ where: { googleId } });
  }

  /**
   * Google Sign-In upsert (auth.service.ts#googleLogin). Three cases, in
   * order: an existing Google-linked account signs straight in; an existing
   * password account with a matching, Google-verified email gets `googleId`
   * linked onto it so the same person doesn't end up with two accounts;
   * otherwise a new account is created. `hashedPassword` fills the required
   * `password` column for a Google-only account — the caller generates a
   * random one so email/password login stays a dead end until the user sets
   * their own via change-password.
   */
  async findOrCreateByGoogle(
    profile: {
      googleId: string;
      email: string;
      fullName: string;
      avatarUrl?: string;
    },
    hashedPassword: string,
  ) {
    const byGoogleId = await this.findByGoogleId(profile.googleId);
    if (byGoogleId) {
      return { user: byGoogleId, isNewUser: false };
    }

    const byEmail = await this.prisma.user.findUnique({
      where: { email: profile.email },
    });
    if (byEmail) {
      const linked = await this.prisma.user.update({
        where: { id: byEmail.id },
        data: {
          googleId: profile.googleId,
          avatarUrl: byEmail.avatarUrl ?? profile.avatarUrl,
        },
      });
      return { user: linked, isNewUser: false };
    }

    const created = await this.prisma.user.create({
      data: {
        googleId: profile.googleId,
        email: profile.email,
        fullName: profile.fullName,
        avatarUrl: profile.avatarUrl,
        password: hashedPassword,
      },
    });
    return { user: created, isNewUser: true };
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
          lockedUntil: new Date(
            Date.now() + UserService.LOCKOUT_MINUTES * 60 * 1000,
          ),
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

  /** Role NAMEs (Role's PK) — this is what gets signed into the JWT now; see auth.service.ts. */
  async getUserRoles(userId: number): Promise<string[]> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { roles: { include: { role: true } } },
    });

    if (!user) return [];

    return user.roles.map((ur) => ur.role.name);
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
   * Everything `GET /auth/me` needs, in one traversal.
   *
   * It used to take three: `findOne`, `getUserRoles` and `getUserPermissions`
   * each walked the same user→roles→role subtree, the last of them four levels
   * deep, to build one response. They are all reachable from a single include,
   * so this is the same answer for a third of the work.
   *
   * Deliberately NOT cached, and that is the point of the endpoint — see
   * AuthService.getCurrentUser. The redundancy was the problem; the database
   * read is the feature.
   */
  async findOneWithRolesAndPermissions(id: number) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        email: true,
        fullName: true,
        isActive: true,
        roles: {
          select: {
            role: {
              select: {
                name: true,
                permissions: {
                  select: { permission: { select: { code: true } } },
                },
              },
            },
          },
        },
      },
    });

    if (!user) return null;

    const { roles, ...rest } = user;

    // Deduped across roles: two roles granting the same permission is normal
    // and must not surface it twice. Same Set logic as getUserPermissions.
    const permissions = new Set<string>();
    for (const ur of roles) {
      for (const rp of ur.role.permissions) {
        permissions.add(rp.permission.code);
      }
    }

    return {
      ...rest,
      roles: roles.map((ur) => ur.role.name),
      permissions: Array.from(permissions),
    };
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
      const updated = await this.prisma.$transaction(async (tx) => {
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

      // The signed-in user's roles just changed — their cached permission
      // set is stale until the next TTL expiry unless bumped now.
      if (roleIds !== undefined) {
        await this.permissionsCacheService.invalidateAll();
      }

      return updated;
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

    const updated = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.user.update({
        where: { id },
        data: { isActive },
      });

      if (isDeactivating) {
        await tx.refreshToken.updateMany({
          where: { userId: id, revoked: false },
          // `expiresAt` alongside `revoked`, and not by choice: rotation now
          // leaves a row revoked-but-briefly-usable (RefreshTokenService's
          // ROTATION_GRACE_MS), so `revoked: true` on its own no longer ends a
          // session — the row would keep validating for the rest of its 30
          // days. Every revocation must bring the expiry forward with it.
          data: { revoked: true, expiresAt: new Date() },
        });
      }

      return updated;
    });

    // Revoking the refresh tokens above ends the *session*, but the access
    // token already issued lives for another 15 minutes and its permissions
    // are served from cache — so without this bump a user deactivated here
    // keeps passing RequirePermissionGuard for up to CACHE_TTL_SECONDS.
    //
    // Bumped unconditionally, not only when deactivating: re-activating
    // someone should take effect just as promptly, and the cost is one INCR
    // on a rare admin path.
    await this.permissionsCacheService.invalidateAll();

    return updated;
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
    const deleted = await this.prisma.user.delete({
      where: { id: user.id },
    });

    // Same reasoning as updateStatus: the row is gone, but a cached permission
    // set keyed on their id would still satisfy the guards until it expires.
    await this.permissionsCacheService.invalidateAll();

    return deleted;
  }
}

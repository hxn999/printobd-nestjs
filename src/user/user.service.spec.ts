import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { UserService } from './user.service';
import { PrismaService } from '../prisma/prisma.service';
import { PermissionsCacheService } from '../rbac/permissions-cache.service';

const fakePermissionsCacheService = () => ({
  invalidateAll: jest.fn(),
  getPermissions: jest.fn(),
});

/**
 * Guards docs/hardening-plan.md #18. The password hash is now omitted by
 * default at the PrismaService level (see prisma.service.ts) — these
 * assertions are about which queries explicitly opt back in via `omit:
 * { password: false }`. Only login (findByEmail) and change-password
 * (findOneWithPassword) may; everything a client can reach (findAll,
 * findOne, create, update) must rely on the default.
 */
describe('UserService (password exposure)', () => {
  let service: UserService;
  let prisma: {
    user: {
      findUnique: jest.Mock;
      findMany: jest.Mock;
      count: jest.Mock;
    };
  };

  beforeEach(async () => {
    prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue({ id: 1, roles: [] }),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UserService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: PermissionsCacheService,
          useValue: fakePermissionsCacheService(),
        },
      ],
    }).compile();

    service = module.get(UserService);
  });

  it('findByEmail opts back into the password hash for login', async () => {
    await service.findByEmail('user@example.com');

    expect(prisma.user.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ omit: { password: false } }),
    );
  });

  it('findOneWithPassword opts back into the password hash for change-password', async () => {
    await service.findOneWithPassword(1);

    expect(prisma.user.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ omit: { password: false } }),
    );
  });

  it('findOneWithPassword 404s instead of returning an undefined hash', async () => {
    prisma.user.findUnique.mockResolvedValueOnce(null);

    await expect(service.findOneWithPassword(999)).rejects.toThrow(
      NotFoundException,
    );
  });

  /**
   * The single-query replacement for what GET /auth/me used to do in three.
   * The dedupe matters: two roles granting the same permission is normal, and
   * the old getUserPermissions collapsed them through a Set.
   */
  it('findOneWithRolesAndPermissions flattens roles and dedupes permissions', async () => {
    prisma.user.findUnique.mockResolvedValueOnce({
      id: 1,
      email: 'a@b.c',
      fullName: 'A',
      isActive: true,
      roles: [
        {
          role: {
            name: 'STAFF',
            permissions: [
              { permission: { code: 'user:read' } },
              { permission: { code: 'order:read' } },
            ],
          },
        },
        {
          role: {
            name: 'MANAGER',
            // Overlaps STAFF — must not appear twice.
            permissions: [{ permission: { code: 'user:read' } }],
          },
        },
      ],
    });

    const result = await service.findOneWithRolesAndPermissions(1);

    expect(result).toEqual({
      id: 1,
      email: 'a@b.c',
      fullName: 'A',
      isActive: true,
      roles: ['STAFF', 'MANAGER'],
      permissions: ['user:read', 'order:read'],
    });
  });

  it('findOneWithRolesAndPermissions returns null for a missing user', async () => {
    prisma.user.findUnique.mockResolvedValueOnce(null);

    await expect(
      service.findOneWithRolesAndPermissions(999),
    ).resolves.toBeNull();
  });

  it('findOne (the client-facing read) does not request the password back', async () => {
    await service.findOne(1);

    const call = prisma.user.findUnique.mock.calls[0][0];
    expect(call.omit).toBeUndefined();
  });

  it('findAll (the client-facing list) does not request the password back', async () => {
    await service.findAll({});

    const call = prisma.user.findMany.mock.calls[0][0];
    expect(call.omit).toBeUndefined();
  });

  it('getUserRoles returns the role names', async () => {
    prisma.user.findUnique.mockResolvedValueOnce({
      id: 1,
      roles: [{ role: { name: 'ADMIN' } }, { role: { name: 'STAFF' } }],
    });

    const roles = await service.getUserRoles(1);

    expect(roles).toEqual(['ADMIN', 'STAFF']);
  });

  it('getUserRoles returns an empty array when the user is gone', async () => {
    prisma.user.findUnique.mockResolvedValueOnce(null);

    const roles = await service.getUserRoles(999);

    expect(roles).toEqual([]);
  });
});

/**
 * hardening-plan #20: deactivating a user must end every session it still
 * holds, or a stolen/shared token keeps working after the account is
 * switched off. `update()` runs inside `$transaction`, so the mock hands the
 * same prisma double back as `tx`.
 */
describe('UserService (deactivation revokes sessions)', () => {
  let service: UserService;
  let prisma: any;
  let permissionsCacheService: ReturnType<typeof fakePermissionsCacheService>;

  beforeEach(async () => {
    prisma = {
      user: {
        findUnique: jest.fn(),
        update: jest.fn().mockResolvedValue({ id: 1 }),
        delete: jest.fn().mockResolvedValue({ id: 1 }),
      },
      userRole: {
        deleteMany: jest.fn(),
        createMany: jest.fn(),
      },
      refreshToken: {
        updateMany: jest.fn(),
      },
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockImplementation((arg: any) =>
      typeof arg === 'function' ? arg(prisma) : Promise.all(arg),
    );
    permissionsCacheService = fakePermissionsCacheService();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UserService,
        { provide: PrismaService, useValue: prisma },
        { provide: PermissionsCacheService, useValue: permissionsCacheService },
      ],
    }).compile();

    service = module.get(UserService);
  });

  const activeUser = { id: 1, isActive: true, roles: [] };

  it('revokes every outstanding refresh token on the true→false edge', async () => {
    prisma.user.findUnique.mockResolvedValue(activeUser);

    await service.updateStatus(1, false);

    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
      where: { userId: 1, revoked: false },
      // `expiresAt` too: rotation leaves a row revoked but briefly usable
      // (RefreshTokenService.ROTATION_GRACE_MS), so the flag on its own no
      // longer ends a session.
      data: { revoked: true, expiresAt: expect.any(Date) },
    });
  });

  it('does not touch sessions on an unrelated update', async () => {
    prisma.user.findUnique.mockResolvedValue(activeUser);

    await service.update(1, { fullName: 'New Name' } as any);

    expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
    expect(permissionsCacheService.invalidateAll).not.toHaveBeenCalled();
  });

  it('invalidates the permissions cache when roleIds are reassigned', async () => {
    prisma.user.findUnique.mockResolvedValue(activeUser);

    await service.update(1, { roleIds: ['ADMIN'] } as any);

    expect(permissionsCacheService.invalidateAll).toHaveBeenCalledTimes(1);
  });

  it('does not re-revoke an already-inactive user', async () => {
    prisma.user.findUnique.mockResolvedValue({
      ...activeUser,
      isActive: false,
    });

    await service.updateStatus(1, false);

    expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
  });

  it('does not revoke sessions on reactivation', async () => {
    prisma.user.findUnique.mockResolvedValue({
      ...activeUser,
      isActive: false,
    });

    await service.updateStatus(1, true);

    expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
  });

  // Revoking refresh tokens ends the session, but the access token already in
  // the user's hands lives ~15 more minutes and its permissions come from
  // cache. Without the bump, a deactivated user keeps passing the permission
  // guard for the rest of the cache TTL.
  it('invalidates the permissions cache when a user is deactivated', async () => {
    prisma.user.findUnique.mockResolvedValue(activeUser);

    await service.updateStatus(1, false);

    expect(permissionsCacheService.invalidateAll).toHaveBeenCalledTimes(1);
  });

  it('invalidates the permissions cache on reactivation too', async () => {
    prisma.user.findUnique.mockResolvedValue({
      ...activeUser,
      isActive: false,
    });

    await service.updateStatus(1, true);

    expect(permissionsCacheService.invalidateAll).toHaveBeenCalledTimes(1);
  });

  it('invalidates the permissions cache when a user is deleted', async () => {
    prisma.user.findUnique.mockResolvedValue(activeUser);

    await service.remove(1);

    expect(permissionsCacheService.invalidateAll).toHaveBeenCalledTimes(1);
  });
});

// hardening-plan #26: progressive lockout after repeated failed logins.
describe('UserService (login lockout)', () => {
  let service: UserService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      user: { update: jest.fn() },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UserService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: PermissionsCacheService,
          useValue: fakePermissionsCacheService(),
        },
      ],
    }).compile();

    service = module.get(UserService);
  });

  it('increments the counter and does not lock below the threshold', async () => {
    prisma.user.update.mockResolvedValue({ failedLoginAttempts: 3 });

    await service.recordFailedLogin(1);

    expect(prisma.user.update).toHaveBeenCalledTimes(1);
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { failedLoginAttempts: { increment: 1 } },
    });
  });

  it('locks the account once the threshold is reached', async () => {
    prisma.user.update.mockResolvedValueOnce({ failedLoginAttempts: 5 });

    await service.recordFailedLogin(1);

    expect(prisma.user.update).toHaveBeenCalledTimes(2);
    expect(prisma.user.update).toHaveBeenLastCalledWith({
      where: { id: 1 },
      data: { lockedUntil: expect.any(Date) },
    });
  });

  it('clears the counter and the lock on success', async () => {
    await service.resetFailedLogins(1);

    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { failedLoginAttempts: 0, lockedUntil: null },
    });
  });
});

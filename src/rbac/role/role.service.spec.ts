import { Test, TestingModule } from '@nestjs/testing';
import { RoleService } from './role.service';
import { PrismaService } from '../../prisma/prisma.service';
import { PermissionsCacheService } from '../permissions-cache.service';
import { autoMock } from '../../test/auto-mock';

describe('RoleService', () => {
  let service: RoleService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [RoleService],
    })
      .useMocker(autoMock)
      .compile();

    service = module.get<RoleService>(RoleService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});

describe('RoleService (permission cache invalidation)', () => {
  let service: RoleService;
  let prisma: any;
  let permissionsCacheService: { invalidateAll: jest.Mock };

  beforeEach(async () => {
    prisma = {
      role: {
        findUnique: jest.fn(),
        create: jest.fn().mockResolvedValue({ name: 'NEW', code: 'NEW' }),
        update: jest.fn().mockResolvedValue({ name: 'ADMIN', code: 'ADM' }),
        delete: jest.fn().mockResolvedValue({ name: 'ADMIN' }),
      },
      rolePermission: {
        deleteMany: jest.fn(),
        createMany: jest.fn(),
      },
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockImplementation((arg: any) =>
      typeof arg === 'function' ? arg(prisma) : Promise.all(arg),
    );
    permissionsCacheService = { invalidateAll: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RoleService,
        { provide: PrismaService, useValue: prisma },
        { provide: PermissionsCacheService, useValue: permissionsCacheService },
      ],
    }).compile();

    service = module.get(RoleService);
  });

  const existingRole = { name: 'ADMIN', code: 'ADM', permissions: [] };

  it("invalidates the cache when a role's permissions are reassigned", async () => {
    prisma.role.findUnique.mockResolvedValue(existingRole);

    await service.update('ADMIN', { permissionIds: [1, 2] } as any);

    expect(permissionsCacheService.invalidateAll).toHaveBeenCalledTimes(1);
  });

  it('does not invalidate on an update that leaves permissions untouched', async () => {
    prisma.role.findUnique.mockResolvedValue(existingRole);

    await service.update('ADMIN', { description: 'x' } as any);

    expect(permissionsCacheService.invalidateAll).not.toHaveBeenCalled();
  });

  it('does not invalidate on create — a new role has no members yet', async () => {
    prisma.role.findUnique.mockResolvedValue({ ...existingRole, name: 'NEW' });

    await service.create({ name: 'NEW', code: 'NEW' } as any);

    expect(permissionsCacheService.invalidateAll).not.toHaveBeenCalled();
  });

  it('invalidates the cache on remove — cascades UserRole/RolePermission', async () => {
    prisma.role.findUnique.mockResolvedValue(existingRole);

    await service.remove('ADMIN');

    expect(permissionsCacheService.invalidateAll).toHaveBeenCalledTimes(1);
  });
});

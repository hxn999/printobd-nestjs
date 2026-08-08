import { Test, TestingModule } from '@nestjs/testing';
import { PermissionService } from './permission.service';
import { PrismaService } from '../../prisma/prisma.service';
import { PermissionsCacheService } from '../permissions-cache.service';
import { autoMock } from '../../test/auto-mock';

describe('PermissionService', () => {
  let service: PermissionService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [PermissionService],
    })
      .useMocker(autoMock)
      .compile();

    service = module.get<PermissionService>(PermissionService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});

describe('PermissionService (permission cache invalidation)', () => {
  let service: PermissionService;
  let prisma: any;
  let permissionsCacheService: { invalidateAll: jest.Mock };

  beforeEach(async () => {
    prisma = {
      permission: {
        create: jest.fn().mockResolvedValue({ id: 2, code: 'NEW_R' }),
        findUnique: jest.fn().mockResolvedValue({ id: 1, code: 'USER_READ' }),
        update: jest.fn().mockResolvedValue({ id: 1, code: 'USER_READ_WRITE' }),
        delete: jest.fn().mockResolvedValue({ id: 1, code: 'USER_READ' }),
      },
    };
    permissionsCacheService = { invalidateAll: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PermissionService,
        { provide: PrismaService, useValue: prisma },
        { provide: PermissionsCacheService, useValue: permissionsCacheService },
      ],
    }).compile();

    service = module.get(PermissionService);
  });

  it('does not invalidate on create — not attached to any role yet', async () => {
    await service.create({ code: 'NEW_R', module: 'US' } as any);

    expect(permissionsCacheService.invalidateAll).not.toHaveBeenCalled();
  });

  it('invalidates the cache on update — code is what the guard compares against', async () => {
    await service.update(1, { code: 'USER_READ_WRITE' } as any);

    expect(permissionsCacheService.invalidateAll).toHaveBeenCalledTimes(1);
  });

  it('invalidates the cache on remove — cascades RolePermission', async () => {
    await service.remove(1);

    expect(permissionsCacheService.invalidateAll).toHaveBeenCalledTimes(1);
  });
});

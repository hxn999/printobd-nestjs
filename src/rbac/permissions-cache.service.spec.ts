import { Test, TestingModule } from '@nestjs/testing';
import { PermissionsCacheService } from './permissions-cache.service';
import { UserService } from '../user/user.service';

const redisInstance = {
  get: jest.fn(),
  set: jest.fn(),
  incr: jest.fn(),
  on: jest.fn(),
  disconnect: jest.fn(),
};

jest.mock('ioredis', () => ({
  __esModule: true,
  default: jest.fn(() => redisInstance),
}));

describe('PermissionsCacheService', () => {
  let service: PermissionsCacheService;
  let userService: jest.Mocked<Pick<UserService, 'getUserPermissions'>>;

  beforeEach(async () => {
    jest.clearAllMocks();
    userService = { getUserPermissions: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PermissionsCacheService,
        { provide: UserService, useValue: userService },
      ],
    }).compile();

    service = module.get(PermissionsCacheService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('getPermissions', () => {
    it('loads from the DB and caches on a miss', async () => {
      redisInstance.get.mockResolvedValueOnce(null); // version
      redisInstance.get.mockResolvedValueOnce(null); // cache key
      userService.getUserPermissions.mockResolvedValue(['USER_READ']);

      const result = await service.getPermissions(7);

      expect(result).toEqual(['USER_READ']);
      expect(userService.getUserPermissions).toHaveBeenCalledWith(7);
      expect(redisInstance.set).toHaveBeenCalledWith(
        'rbac:perm:v0:7',
        JSON.stringify(['USER_READ']),
        'EX',
        60,
      );
    });

    it('returns the cached value without hitting the DB', async () => {
      redisInstance.get.mockResolvedValueOnce('0'); // version
      redisInstance.get.mockResolvedValueOnce(JSON.stringify(['USER_READ', 'PRINT_ORDER_READ_WRITE']));

      const result = await service.getPermissions(7);

      expect(result).toEqual(['USER_READ', 'PRINT_ORDER_READ_WRITE']);
      expect(userService.getUserPermissions).not.toHaveBeenCalled();
    });

    it('falls back to the DB loader when a Redis read throws', async () => {
      redisInstance.get.mockRejectedValueOnce(new Error('ECONNREFUSED'));
      userService.getUserPermissions.mockResolvedValue(['USER_READ']);

      const result = await service.getPermissions(7);

      expect(result).toEqual(['USER_READ']);
      expect(userService.getUserPermissions).toHaveBeenCalledWith(7);
    });

    it('still returns freshly-loaded permissions when the cache write fails', async () => {
      redisInstance.get.mockResolvedValueOnce('0');
      redisInstance.get.mockResolvedValueOnce(null);
      redisInstance.set.mockRejectedValueOnce(new Error('write failed'));
      userService.getUserPermissions.mockResolvedValue(['USER_READ']);

      const result = await service.getPermissions(7);

      expect(result).toEqual(['USER_READ']);
    });

    it('uses a different cache key after the version has been bumped', async () => {
      redisInstance.get.mockResolvedValueOnce('1'); // version
      redisInstance.get.mockResolvedValueOnce(null); // cache key
      userService.getUserPermissions.mockResolvedValue(['USER_READ']);

      await service.getPermissions(7);

      expect(redisInstance.get).toHaveBeenCalledWith('rbac:perm:v1:7');
      expect(redisInstance.set).toHaveBeenCalledWith(
        'rbac:perm:v1:7',
        JSON.stringify(['USER_READ']),
        'EX',
        60,
      );
    });
  });

  describe('invalidateAll', () => {
    it('increments the global version key', async () => {
      await service.invalidateAll();

      expect(redisInstance.incr).toHaveBeenCalledWith('rbac:perm:version');
    });

    it('swallows a Redis error instead of throwing', async () => {
      redisInstance.incr.mockRejectedValueOnce(new Error('ECONNREFUSED'));

      await expect(service.invalidateAll()).resolves.toBeUndefined();
    });
  });

  describe('onModuleDestroy', () => {
    it('disconnects the Redis client', () => {
      service.onModuleDestroy();

      expect(redisInstance.disconnect).toHaveBeenCalled();
    });
  });
});

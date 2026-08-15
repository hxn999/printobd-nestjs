import { Test, TestingModule } from '@nestjs/testing';
import Redis from 'ioredis';
import { CacheService } from './cache.service';
import { MAX_TTL_SECONDS } from './cache.constants';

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

describe('CacheService', () => {
  const ORIGINAL_ENV = process.env;

  async function build(): Promise<CacheService> {
    const module: TestingModule = await Test.createTestingModule({
      providers: [CacheService],
    }).compile();
    return module.get(CacheService);
  }

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...ORIGINAL_ENV };
    delete process.env.CACHE_ENABLED;
    delete process.env.REDIS_CACHE_DB;
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  describe('client construction', () => {
    /**
     * The guard that keeps the cache off db 0. If this ever fails, the cache
     * has been pointed at BullMQ's database and can address queue keys.
     */
    it('connects on db 1 and fails fast, not on the BullMQ connection', async () => {
      await build();

      expect(Redis).toHaveBeenCalledWith(
        expect.objectContaining({ db: 1, maxRetriesPerRequest: 1 }),
      );
    });

    it('honours REDIS_CACHE_DB when set', async () => {
      process.env.REDIS_CACHE_DB = '3';

      await build();

      expect(Redis).toHaveBeenCalledWith(expect.objectContaining({ db: 3 }));
    });

    it('registers an error handler so a Redis blip cannot crash the process', async () => {
      await build();

      expect(redisInstance.on).toHaveBeenCalledWith(
        'error',
        expect.any(Function),
      );
    });
  });

  describe('wrap', () => {
    it('loads and stores with an expiry on a miss', async () => {
      const service = await build();
      redisInstance.get.mockResolvedValueOnce(null); // version
      redisInstance.get.mockResolvedValueOnce(null); // data
      const loader = jest.fn().mockResolvedValue({ hello: 'world' });

      const result = await service.wrap(
        { ns: 'pricing', id: 'card:public' },
        300,
        loader,
      );

      expect(result).toEqual({ hello: 'world' });
      expect(loader).toHaveBeenCalledTimes(1);
      expect(redisInstance.set).toHaveBeenCalledWith(
        'cache:pricing:_:v0:card:public',
        JSON.stringify({ v: { hello: 'world' } }),
        'EX',
        300,
      );
    });

    it('returns the cached value without calling the loader on a hit', async () => {
      const service = await build();
      redisInstance.get.mockResolvedValueOnce('0');
      redisInstance.get.mockResolvedValueOnce(
        JSON.stringify({ v: { hello: 'cached' } }),
      );
      const loader = jest.fn();

      const result = await service.wrap(
        { ns: 'pricing', id: 'card:public' },
        300,
        loader,
      );

      expect(result).toEqual({ hello: 'cached' });
      expect(loader).not.toHaveBeenCalled();
    });

    /**
     * A legitimately-empty answer has to be cacheable, or the lookups that
     * most need caching (no printer for this user, no release on this channel)
     * would re-query on every single request.
     */
    it('caches and returns a null result distinguishably from a miss', async () => {
      const service = await build();
      redisInstance.get.mockResolvedValueOnce('0');
      redisInstance.get.mockResolvedValueOnce(JSON.stringify({ v: null }));
      const loader = jest.fn();

      const result = await service.wrap(
        { ns: 'printer', id: 'byUser:7' },
        60,
        loader,
      );

      expect(result).toBeNull();
      expect(loader).not.toHaveBeenCalled();
    });

    it('includes the scope in the key so entities version independently', async () => {
      const service = await build();
      redisInstance.get.mockResolvedValueOnce('4');
      redisInstance.get.mockResolvedValueOnce(null);

      await service.wrap({ ns: 'queue', scope: 12, id: 'p1:l10' }, 10, () =>
        Promise.resolve([]),
      );

      expect(redisInstance.get).toHaveBeenCalledWith('cache:queue:12:version');
      expect(redisInstance.set).toHaveBeenCalledWith(
        'cache:queue:12:v4:p1:l10',
        expect.any(String),
        'EX',
        10,
      );
    });

    it('reads a new key once the version has been bumped', async () => {
      const service = await build();
      redisInstance.get.mockResolvedValueOnce('1');
      redisInstance.get.mockResolvedValueOnce(null);

      await service.wrap({ ns: 'fleet', id: 'control' }, 30, () =>
        Promise.resolve({}),
      );

      expect(redisInstance.get).toHaveBeenCalledWith('cache:fleet:_:v1:control');
    });

    it('falls back to the database when the read fails', async () => {
      const service = await build();
      redisInstance.get.mockRejectedValueOnce(new Error('connection refused'));
      const loader = jest.fn().mockResolvedValue('from-db');

      await expect(
        service.wrap({ ns: 'fleet', id: 'control' }, 30, loader),
      ).resolves.toBe('from-db');
      expect(loader).toHaveBeenCalledTimes(1);
    });

    it('still returns the loaded value when the write fails', async () => {
      const service = await build();
      redisInstance.get.mockResolvedValueOnce('0');
      redisInstance.get.mockResolvedValueOnce(null);
      redisInstance.set.mockRejectedValueOnce(new Error('OOM'));
      const loader = jest.fn().mockResolvedValue('from-db');

      await expect(
        service.wrap({ ns: 'fleet', id: 'control' }, 30, loader),
      ).resolves.toBe('from-db');
    });

    /** A poisoned key must not be able to wedge a route until its TTL expires. */
    it('falls back to the database on malformed cached JSON', async () => {
      const service = await build();
      redisInstance.get.mockResolvedValueOnce('0');
      redisInstance.get.mockResolvedValueOnce('{ not json');
      const loader = jest.fn().mockResolvedValue('from-db');

      await expect(
        service.wrap({ ns: 'fleet', id: 'control' }, 30, loader),
      ).resolves.toBe('from-db');
    });

    /**
     * A BigInt makes JSON.stringify throw. The request must still be served —
     * this is the quiet failure mode called out in the service doc comment.
     */
    it('serves the request even when the value cannot be serialized', async () => {
      const service = await build();
      redisInstance.get.mockResolvedValueOnce('0');
      redisInstance.get.mockResolvedValueOnce(null);
      const loader = jest.fn().mockResolvedValue({ size: BigInt(42) });

      const result = await service.wrap(
        { ns: 'release', id: 'latest:stable' },
        120,
        loader,
      );

      expect(result).toEqual({ size: BigInt(42) });
    });

    it('clamps an oversized TTL', async () => {
      const service = await build();
      redisInstance.get.mockResolvedValueOnce('0');
      redisInstance.get.mockResolvedValueOnce(null);

      await service.wrap({ ns: 'fleet', id: 'control' }, 99_999, () =>
        Promise.resolve('x'),
      );

      expect(redisInstance.set).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        'EX',
        MAX_TTL_SECONDS,
      );
    });

    it('clamps a zero or negative TTL up to one second', async () => {
      const service = await build();
      redisInstance.get.mockResolvedValueOnce('0');
      redisInstance.get.mockResolvedValueOnce(null);

      await service.wrap({ ns: 'fleet', id: 'control' }, 0, () =>
        Promise.resolve('x'),
      );

      expect(redisInstance.set).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        'EX',
        1,
      );
    });
  });

  describe('invalidate', () => {
    it('bumps the version counter for the namespace', async () => {
      const service = await build();

      await service.invalidate('pricing');

      expect(redisInstance.incr).toHaveBeenCalledWith('cache:pricing:_:version');
    });

    it('bumps only the scoped counter when a scope is given', async () => {
      const service = await build();

      await service.invalidate('queue', 12);

      expect(redisInstance.incr).toHaveBeenCalledWith('cache:queue:12:version');
    });

    /** The caller's write already committed; failing their request now would be worse. */
    it('does not throw when the bump fails', async () => {
      const service = await build();
      redisInstance.incr.mockRejectedValueOnce(new Error('connection refused'));

      await expect(service.invalidate('queue', 12)).resolves.toBeUndefined();
    });

    it('never deletes keys', async () => {
      const service = await build();

      await service.invalidate('queue', 12);

      expect(redisInstance).not.toHaveProperty('flushdb');
      expect(redisInstance.incr).toHaveBeenCalledTimes(1);
    });
  });

  describe('CACHE_ENABLED=false', () => {
    it('bypasses Redis entirely and calls the loader', async () => {
      process.env.CACHE_ENABLED = 'false';
      const service = await build();
      const loader = jest.fn().mockResolvedValue('from-db');

      const result = await service.wrap(
        { ns: 'fleet', id: 'control' },
        30,
        loader,
      );

      expect(result).toBe('from-db');
      expect(service.enabled).toBe(false);
      expect(redisInstance.get).not.toHaveBeenCalled();
      expect(redisInstance.set).not.toHaveBeenCalled();
    });

    it('makes invalidate a no-op', async () => {
      process.env.CACHE_ENABLED = 'false';
      const service = await build();

      await service.invalidate('queue', 12);

      expect(redisInstance.incr).not.toHaveBeenCalled();
    });
  });

  it('disconnects on shutdown', async () => {
    const service = await build();

    service.onModuleDestroy();

    expect(redisInstance.disconnect).toHaveBeenCalledTimes(1);
  });
});

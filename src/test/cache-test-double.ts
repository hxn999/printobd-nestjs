import { CacheService } from '../lib/cache/cache.service';

/**
 * A CacheService that always calls the loader and records invalidations.
 *
 * Pass-through rather than auto-mocked, and the difference matters: `autoMock`
 * hands back a bare `jest.fn()` for every property, so `wrap()` would return
 * `undefined` and the awaited result would be `undefined` where a printer or a
 * page of orders was expected. The failure surfaces far from its cause — a
 * 500 on every device and printer-order route, with nothing in the message
 * pointing at the cache.
 *
 * Transparent is also the right semantics for the suites that use this: they
 * assert on the `where` clauses of the queries underneath, and those queries
 * have to actually run.
 */
export function fakeCacheService() {
  return {
    enabled: false,
    wrap: jest.fn(<T>(_key: unknown, _ttl: number, loader: () => Promise<T>) =>
      loader(),
    ),
    invalidate: jest.fn(async () => {}),
  };
}

/** Ready-made provider for `Test.createTestingModule({ providers: [...] })`. */
export const passThroughCacheProvider = {
  provide: CacheService,
  useValue: fakeCacheService(),
};

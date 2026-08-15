import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import { redisConnection } from '../redis.config';
import {
  CacheNamespace,
  DEFAULT_CACHE_DB,
  MAX_TTL_SECONDS,
} from './cache.constants';

/**
 * Identifies one cache entry.
 *
 * `scope` exists so a namespace can be invalidated per-entity rather than
 * globally: the shop queue is versioned per printer, so one shop marking a job
 * printed does not throw away every other shop's cached queue. Omitting it
 * gives the namespace a single global counter, which is the right shape when
 * writes are rare (pricing, printer identity) and a reverse index would cost
 * more than the over-invalidation it saves — the same trade PermissionsCache-
 * Service documents.
 */
export interface CacheKey {
  ns: CacheNamespace;
  scope?: string | number;
  /**
   * Identifies the entry within (ns, scope). MUST come from a bounded domain —
   * a clamped page number, a channel name, a user id. Never raw request input:
   * `page=1`, `1.0`, `01` and `1e0` are four different strings and would mint
   * four keys, which against a `noeviction` Redis is a denial-of-service on
   * the job queue rather than merely a wasteful cache.
   */
  id: string;
}

/** Wrapper that lets a legitimately-empty result be cached distinguishably from a miss. */
interface Boxed<T> {
  v: T;
}

/**
 * Read-through cache over Redis.
 *
 * Generalises the pattern established by PermissionsCacheService (which
 * predates it and deliberately stays on its own — see the note there). Three
 * properties are load-bearing:
 *
 * 1. **Fail-open.** Every Redis failure falls through to the loader. A cache
 *    outage must degrade latency, never turn into a 500.
 * 2. **Every entry has a TTL.** `wrap` is the only way to write, and it always
 *    sets one. Prod Redis runs `--maxmemory-policy noeviction` because it is a
 *    BullMQ queue: once full it *rejects writes*, so an unbounded cache here
 *    would surface as failed payment-verification enqueues. There is no
 *    un-TTL'd `set()` on this class, on purpose.
 * 3. **Its own client, on its own db.** `maxRetriesPerRequest: 1` (fail fast —
 *    a stalled GET should fall back to Postgres, not hang the request) and
 *    `db: 1` so nothing here can ever address a queue key.
 */
@Injectable()
export class CacheService implements OnModuleDestroy {
  private readonly logger = new Logger(CacheService.name);
  private readonly redis: Redis;

  /** False when CACHE_ENABLED=false — the kill switch. `wrap` then degenerates to the loader. */
  readonly enabled: boolean;

  constructor() {
    this.enabled = process.env.CACHE_ENABLED !== 'false';

    const db = Number(process.env.REDIS_CACHE_DB ?? DEFAULT_CACHE_DB);
    this.redis = new Redis({
      ...redisConnection,
      db,
      // Deliberately not the BullMQ connection's `null`: that makes a blocking
      // command retry forever, which is right for a worker and exactly wrong
      // for a cache read sitting in front of a request.
      maxRetriesPerRequest: 1,
    });

    // Without a handler an ioredis 'error' event is an unhandled exception and
    // takes the process down — a Redis blip must not do that.
    this.redis.on('error', (err) => {
      this.logger.warn(`Redis error (cache degraded): ${err.message}`);
    });

    if (!this.enabled) {
      this.logger.warn('CACHE_ENABLED=false — every read goes to the database');
    }
  }

  /**
   * Returns the cached value, or loads, stores and returns it.
   *
   * `T` must survive a JSON round trip, and Prisma rows generally do not:
   * `Decimal` and `Date` come back as strings, and a `BigInt` makes
   * JSON.stringify *throw*. Cache the response-shaped projection instead —
   * and note the failure mode if you don't, because it is quiet: the throw is
   * caught here, the loader still returns the right answer, and the only
   * symptom is a cache that never populates while every request pays for a
   * failed Redis round trip on top of the query it was meant to save.
   */
  async wrap<T>(
    key: CacheKey,
    ttlSeconds: number,
    loader: () => Promise<T>,
  ): Promise<T> {
    if (!this.enabled) return loader();

    try {
      const version = await this.version(key.ns, key.scope);
      const dataKey = this.dataKey(key, version);

      const cached = await this.redis.get(dataKey);
      if (cached !== null) {
        return (JSON.parse(cached) as Boxed<T>).v;
      }

      const value = await loader();

      // Boxed so a legitimately-null result (no printer for this user, no
      // release on this channel) is cacheable and still distinguishable from a
      // miss. Unboxed, those would re-query on every single request — the
      // precise case the cache exists to prevent.
      const boxed: Boxed<T> = { v: value };
      await this.redis.set(
        dataKey,
        JSON.stringify(boxed),
        'EX',
        this.clampTtl(ttlSeconds),
      );

      return value;
    } catch (err: any) {
      this.logger.warn(
        `Cache read failed for ${key.ns}, falling back to the database: ${err.message}`,
      );
      return loader();
    }
  }

  /**
   * Retires every entry under (ns, scope) with one INCR.
   *
   * Call this AFTER the write commits, never inside the transaction: a bump
   * inside a transaction that later rolls back invalidates for nothing, and
   * worse, a concurrent reader could repopulate the cache from the pre-commit
   * snapshot and pin the stale value for a full TTL.
   *
   * Never deletes keys. The old version's entries are unreachable the instant
   * the counter moves and expire on their own — which is why no `SCAN`, and
   * emphatically no `FLUSHDB`, appears anywhere in this class.
   */
  async invalidate(ns: CacheNamespace, scope?: string | number): Promise<void> {
    if (!this.enabled) return;

    try {
      await this.redis.incr(this.versionKey(ns, scope));
    } catch (err: any) {
      // Swallowed: the caller's write already succeeded, and failing their
      // request now would be worse than serving a stale read until the TTL
      // expires. That backstop is why every entry has one.
      this.logger.warn(
        `Cache invalidation failed for ${ns}: ${err.message} — entries expire within their TTL`,
      );
    }
  }

  private async version(
    ns: CacheNamespace,
    scope?: string | number,
  ): Promise<string> {
    return (await this.redis.get(this.versionKey(ns, scope))) ?? '0';
  }

  private versionKey(ns: CacheNamespace, scope?: string | number): string {
    return `cache:${ns}:${scope ?? '_'}:version`;
  }

  private dataKey(key: CacheKey, version: string): string {
    return `cache:${key.ns}:${key.scope ?? '_'}:v${version}:${key.id}`;
  }

  /** Guarantees a sane, finite expiry regardless of what the call site passed. */
  private clampTtl(ttlSeconds: number): number {
    if (!Number.isFinite(ttlSeconds)) return MAX_TTL_SECONDS;
    return Math.min(Math.max(Math.trunc(ttlSeconds), 1), MAX_TTL_SECONDS);
  }

  onModuleDestroy() {
    this.redis.disconnect();
  }
}

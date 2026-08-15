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

type Outcome = 'hit' | 'miss' | 'error' | 'unwritable';

interface NamespaceStats {
  hit: number;
  miss: number;
  /** Redis was unreachable — the read fell through to the database. */
  error: number;
  /** The value loaded fine but could not be stored (almost always a bigint). */
  unwritable: number;
}

/**
 * How often the hit-rate summary is written to stdout.
 *
 * 60s because these lines are the signal an operator actually reads, and they
 * go to Loki via the docker json-file driver — one line per active namespace
 * per minute is cheap to keep for a long time, whereas per-request logging on
 * a path polled every ten seconds is not.
 */
const SUMMARY_INTERVAL_MS = 60_000;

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

  /** CACHE_DEBUG=true — a line per operation. Off by default; see the flag's doc in env.validation.ts. */
  private readonly debug: boolean;

  private readonly stats = new Map<CacheNamespace, NamespaceStats>();
  private summaryTimer?: NodeJS.Timeout;

  constructor() {
    this.enabled = process.env.CACHE_ENABLED !== 'false';
    this.debug = process.env.CACHE_DEBUG === 'true';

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
      return;
    }

    this.logger.log(
      `cache enabled on redis db ${db}${this.debug ? ' (CACHE_DEBUG=true — per-operation logging)' : ''}`,
    );

    this.summaryTimer = setInterval(
      () => this.logSummary(),
      SUMMARY_INTERVAL_MS,
    );
    // A reporting timer must never be the reason the process stays alive —
    // without this the API would refuse to exit on SIGTERM and the deploy
    // would sit through the full docker stop timeout on every roll.
    this.summaryTimer.unref();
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

    const label = this.label(key);

    // Non-null once we know which key a miss should be written back to. Left
    // null when Redis is unreachable, so a failed read does not turn into a
    // doomed write on the next line.
    let dataKey: string | null = null;

    try {
      const version = await this.version(key.ns, key.scope);
      dataKey = this.dataKey(key, version);

      const cached = await this.redis.get(dataKey);
      if (cached !== null) {
        try {
          const value = (JSON.parse(cached) as Boxed<T>).v;
          this.record(key.ns, 'hit');
          if (this.debug) this.logger.debug(`HIT  ${label}`);
          return value;
        } catch {
          // A poisoned entry must not wedge this key until its TTL runs out.
          // Fall through and reload; `dataKey` survives so the write below
          // overwrites the bad value rather than leaving it to be re-read.
          this.logger.warn(`Discarding unparseable cache entry ${dataKey}`);
        }
      }

      this.record(key.ns, 'miss');
      if (this.debug) this.logger.debug(`MISS ${label} -> db`);
    } catch (err: any) {
      // Redis is unreachable or misbehaving. Serve from the database and do
      // not attempt the write-back.
      dataKey = null;
      this.record(key.ns, 'error');
      this.logger.warn(
        `Cache unavailable for ${label}, serving from the database: ${err.message}`,
      );
    }

    // OUTSIDE the try, and that placement is the whole point: the loader used
    // to sit inside it, so a loader that threw was caught by the cache's own
    // handler and then run a SECOND time by the fallback — a double query at
    // precisely the moment the database is already in trouble, reported as a
    // cache failure rather than the database error it actually was. Out here
    // it runs exactly once and its exceptions propagate untouched.
    const value = await loader();

    if (dataKey !== null) {
      try {
        // Boxed so a legitimately-null result (no printer for this user, no
        // release on this channel) is cacheable and still distinguishable from
        // a miss. Unboxed, those would re-query on every single request — the
        // precise case the cache exists to prevent.
        const boxed: Boxed<T> = { v: value };
        await this.redis.set(
          dataKey,
          JSON.stringify(boxed),
          'EX',
          this.clampTtl(ttlSeconds),
        );
      } catch (err: any) {
        // Includes the bigint case: JSON.stringify throws on one, and without
        // this counter that failure is invisible — every request would keep
        // returning correct data while the cache silently never populated.
        this.record(key.ns, 'unwritable');
        this.logger.warn(`Cache write failed for ${label}: ${err.message}`);
      }
    }

    return value;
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

  /** Human-readable identity of one entry, for a log line. */
  private label(key: CacheKey): string {
    return key.scope === undefined
      ? `${key.ns}/${key.id}`
      : `${key.ns}[${key.scope}]/${key.id}`;
  }

  private record(ns: CacheNamespace, outcome: Outcome): void {
    let s = this.stats.get(ns);
    if (!s) {
      s = { hit: 0, miss: 0, error: 0, unwritable: 0 };
      this.stats.set(ns, s);
    }
    s[outcome]++;
  }

  /**
   * One line per active namespace per minute, then reset.
   *
   * This is the number worth watching, and it is the one `pg_stat_statements`
   * cannot give you: a raw query count there is cumulative with no window, so
   * the same figure means "working" or "dead" depending on how long the stats
   * have been accumulating. A hit rate over a known 60s window is unambiguous.
   *
   * Silent when nothing happened, so an idle stack does not write a line a
   * minute forever.
   */
  private logSummary(): void {
    for (const [ns, s] of this.stats) {
      const total = s.hit + s.miss + s.error;
      if (total === 0 && s.unwritable === 0) continue;

      const rate = total > 0 ? ((s.hit / total) * 100).toFixed(1) : '0.0';
      this.logger.log(
        `cache ns=${ns} hits=${s.hit} misses=${s.miss} hitRate=${rate}% ` +
          `redisDown=${s.error} unwritable=${s.unwritable} window=60s`,
      );
    }
    this.stats.clear();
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
    if (this.summaryTimer) clearInterval(this.summaryTimer);
    // Flush whatever the last partial window saw, so a restart does not
    // swallow the readings from the minute it happened in.
    this.logSummary();
    this.redis.disconnect();
  }
}

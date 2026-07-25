import type { RedisOptions } from 'ioredis';

/**
 * Single source of truth for the Redis connection used by both the BullMQ
 * producer (NestJS API) and the standalone worker process.
 *
 * `maxRetriesPerRequest: null` is REQUIRED for BullMQ blocking connections —
 * without it, ioredis's default (20) makes an in-flight blocking command
 * (BZPOPMIN) reject on a transient network/CPU stall and the worker silently
 * stops consuming until it happens to reconnect.
 */
export const redisConnection: RedisOptions = {
  host: process.env.REDIS_HOST ?? 'redis',
  port: Number(process.env.REDIS_PORT ?? 6379),
  password: process.env.REDIS_PASSWORD || undefined,
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
  // Reconnect forever with a capped backoff instead of giving up.
  retryStrategy: (times) => Math.min(times * 500, 5000),
};

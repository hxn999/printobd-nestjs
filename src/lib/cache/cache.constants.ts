/**
 * Namespaces are the unit of invalidation: each one owns a version counter,
 * and bumping it retires every entry underneath in a single INCR. Adding a
 * namespace here is the only way to cache something new — which is the point,
 * because it forces the "what writes this, and where does the bump go?"
 * question to be answered before any key is written.
 */
export const CACHE_NAMESPACES = [
  'queue',
  'fleet',
  'pricing',
  'printer',
  'release',
] as const;

export type CacheNamespace = (typeof CACHE_NAMESPACES)[number];

/**
 * Every TTL in the app, in one table, in seconds.
 *
 * These are deliberately short. Correctness on the invalidated paths comes
 * from the version bump at the write site, not from expiry — the TTL is only
 * there to bound the blast radius of a bump that never happened (a crash
 * between the DB commit and the INCR, or a Redis blip). `fleetControl` is the
 * exception: it has no writer to hang a bump on, so its TTL *is* the
 * mechanism. See CheckInService.loadControl for why 30s is safe there.
 */
export const CACHE_TTL_SECONDS = {
  printerQueue: 10,
  fleetControl: 30,
  pricingCardPublic: 300,
  printerIdentity: 60,
  release: 120,
} as const;

/**
 * Hard ceiling applied inside `wrap`. A mistyped TTL should degrade the cache,
 * not pin a key in a `noeviction` instance until someone notices.
 */
export const MAX_TTL_SECONDS = 900;

/**
 * Logical Redis db for the cache. **Not 0** — that is BullMQ's, and the queue
 * is the one thing in this system that must never lose data to us.
 *
 * This buys namespace isolation, NOT a memory budget: `maxmemory` and
 * `maxmemory-policy` are instance-wide settings. The cache is kept small by
 * the bounded-key discipline described in cache.service.ts, not by this.
 */
export const DEFAULT_CACHE_DB = 1;

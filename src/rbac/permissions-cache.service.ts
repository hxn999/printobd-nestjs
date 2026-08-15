import {
  forwardRef,
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
} from '@nestjs/common';
import Redis from 'ioredis';
import { redisConnection } from '../lib/redis.config';
import { UserService } from '../user/user.service';

const VERSION_KEY = 'rbac:perm:version';
const CACHE_TTL_SECONDS = 60;

/**
 * Permissions used to be baked into the JWT; now the token only carries role
 * names (see UserPayload in auth.service.ts), so guards resolve permissions
 * from the DB on every request. This cache avoids that join on the common
 * case. Invalidation is one global version bump, not per-user/per-role
 * bookkeeping — RBAC mutations are rare next to authenticated requests, so
 * over-invalidating everyone's cache is cheap and needs no reverse
 * role->user index.
 *
 * UserService (the DB loader) is injected here, not into the guards that
 * call getPermissions, so AuthGuard/PublicAuthGuard depend only on this
 * @Global() module — any feature module using them without importing
 * UserModule would otherwise fail DI resolution.
 *
 * Uses its own Redis client rather than the BullMQ connection
 * (lib/redis.config.ts) — that one sets `maxRetriesPerRequest: null` so a
 * blocking BullMQ command retries forever, which is the opposite of what a
 * permission lookup wants: a GET that stalls should fail fast and fall back
 * to the DB (`getPermissions`'s catch block), not hang the request.
 *
 * `lib/cache/cache.service.ts` is the generalised version of this pattern and
 * is what new caches should use. This one predates it and deliberately stays
 * as it is: it sits on the auth path of every authenticated request, it is the
 * only cache with a `forwardRef` knot to untangle, and it lives on **db 0**
 * while CacheService lives on db 1 — so migrating it would open a window
 * during a rolling deploy where old and new instances bump version keys in
 * different databases and neither sees the other's invalidation.
 */
@Injectable()
export class PermissionsCacheService implements OnModuleDestroy {
  private readonly logger = new Logger(PermissionsCacheService.name);
  private readonly redis: Redis;

  constructor(
    @Inject(forwardRef(() => UserService))
    private readonly userService: UserService,
  ) {
    this.redis = new Redis({ ...redisConnection, maxRetriesPerRequest: 1 });
    this.redis.on('error', (err) => {
      this.logger.warn(
        `Redis error (permissions cache disabled): ${err.message}`,
      );
    });
  }

  async getPermissions(userId: number): Promise<string[]> {
    const loader = () => this.userService.getUserPermissions(userId);

    try {
      const version = (await this.redis.get(VERSION_KEY)) ?? '0';
      const cacheKey = `rbac:perm:v${version}:${userId}`;
      const cached = await this.redis.get(cacheKey);
      if (cached !== null) {
        return JSON.parse(cached) as string[];
      }

      const permissions = await loader();
      await this.redis.set(
        cacheKey,
        JSON.stringify(permissions),
        'EX',
        CACHE_TTL_SECONDS,
      );
      return permissions;
    } catch (err: any) {
      this.logger.warn(
        `Permissions cache read failed, falling back to DB: ${err.message}`,
      );
      return loader();
    }
  }

  /** Bumps the global version key, invalidating every user's cached permissions at once. */
  async invalidateAll(): Promise<void> {
    try {
      await this.redis.incr(VERSION_KEY);
    } catch (err: any) {
      this.logger.warn(`Permissions cache invalidation failed: ${err.message}`);
    }
  }

  onModuleDestroy() {
    this.redis.disconnect();
  }
}

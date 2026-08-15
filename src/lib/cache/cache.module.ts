import { Global, Module } from '@nestjs/common';
import { CacheService } from './cache.service';

/**
 * @Global() for the same reason PermissionsCacheModule is: CacheService is
 * injected by services in half a dozen feature modules, and threading an
 * `imports:` entry through each of them is churn that buys nothing. It has no
 * dependencies of its own, so there is no cycle to worry about either.
 */
@Global()
@Module({
  providers: [CacheService],
  exports: [CacheService],
})
export class CacheModule {}

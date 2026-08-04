import { forwardRef, Global, Module } from '@nestjs/common';
import { UserModule } from '../user/user.module';
import { PermissionsCacheService } from './permissions-cache.service';

@Global()
@Module({
  imports: [forwardRef(() => UserModule)],
  providers: [PermissionsCacheService],
  exports: [PermissionsCacheService],
})
export class PermissionsCacheModule {}

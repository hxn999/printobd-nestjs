import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { UserService } from './user.service';
import { UserController } from './user.controller';
import { PermissionsCacheModule } from '../rbac/permissions-cache.module';

@Module({
  imports: [PrismaModule, PermissionsCacheModule],
  exports: [UserService],
  controllers: [UserController],
  providers: [UserService],
})
export class UserModule {}

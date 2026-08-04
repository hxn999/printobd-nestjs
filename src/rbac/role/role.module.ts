import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { RoleService } from './role.service';
import { RoleController } from './role.controller';
import { PermissionsCacheModule } from '../permissions-cache.module';

@Module({
  imports: [PrismaModule, PermissionsCacheModule],
  controllers: [RoleController],
  providers: [RoleService],
})
export class RoleModule {}

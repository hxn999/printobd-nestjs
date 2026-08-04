import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { PermissionService } from './permission.service';
import { PermissionController } from './permission.controller';
import { PermissionsCacheModule } from '../permissions-cache.module';

@Module({
  imports: [PrismaModule, PermissionsCacheModule],
  controllers: [PermissionController],
  providers: [PermissionService],
})
export class PermissionModule {}

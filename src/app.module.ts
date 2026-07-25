import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { VarsityModule } from './location/varsity/varsity.module';
import { AuthModule } from './auth/auth.module';
import { ConfigModule } from '@nestjs/config';
import { PaymentsModule } from './payments/payments.module';
import { HttpModule } from '@nestjs/axios';
import { HealthModule } from './health/health.module';
import { PrismaModule } from './prisma/prisma.module';
import { UserModule } from './user/user.module';
import { PrintingPointModule } from './location/printing-point/printing-point.module';
import { PrinterModule } from './printer/printer.module';
import { PrintModule } from './printing/print/print.module';
import { PrintOrderModule } from './printing/print-order/print-order.module';
import { RoleModule } from './rbac/role/role.module';
import { PermissionModule } from './rbac/permission/permission.module';
import { FileProcessModule } from './printing/file-process/file-process.module';
import { R2Module } from './r2/r2.module';
import { BullModule } from '@nestjs/bullmq';
import { redisConnection } from './lib/redis.config';
import { validateEnv } from './config/env.validation';

@Module({
  imports: [
    UserModule,
    AuthModule,
    HttpModule,
    ConfigModule.forRoot({ isGlobal: true, validate: validateEnv }),
    PaymentsModule,
    HealthModule,
    PrismaModule,
    VarsityModule,
    PrintingPointModule,
    PrinterModule,
    PrintModule,
    PrintOrderModule,
    RoleModule,
    PermissionModule,
    FileProcessModule,
    R2Module,
    BullModule.forRoot({
      connection: redisConnection,
    }),
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}

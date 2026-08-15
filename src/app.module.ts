import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { AppThrottlerGuard } from './common/app-throttler.guard';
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
import { PricingModule } from './printing/pricing/pricing.module';
import { FeedbackModule } from './printing/feedback/feedback.module';
import { RoleModule } from './rbac/role/role.module';
import { PermissionModule } from './rbac/permission/permission.module';
import { PermissionsCacheModule } from './rbac/permissions-cache.module';
import { CacheModule } from './lib/cache/cache.module';
import { FileProcessModule } from './printing/file-process/file-process.module';
import { R2Module } from './r2/r2.module';
import { DevicesModule } from './devices/devices.module';
import { InstallerModule } from './installer/installer.module';
import { BullModule } from '@nestjs/bullmq';
import { redisConnection } from './lib/redis.config';
import { validateEnv } from './config/env.validation';
import { GuestSessionMiddleware } from './common/guest-session.middleware';
import { GUEST_SESSION_ROUTES } from './common/guest-session';

@Module({
  imports: [
    UserModule,
    AuthModule,
    HttpModule,
    ConfigModule.forRoot({ isGlobal: true, validate: validateEnv }),
    // Global baseline limit; routes handling credentials/money/uploads set a
    // tighter named throttler via @Throttle (see auth.controller.ts,
    // file-process.controller.ts).
    ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 100 }]),
    PaymentsModule,
    HealthModule,
    PrismaModule,
    VarsityModule,
    PrintingPointModule,
    PrinterModule,
    PrintModule,
    PrintOrderModule,
    PricingModule,
    FeedbackModule,
    PermissionsCacheModule,
    CacheModule,
    RoleModule,
    PermissionModule,
    FileProcessModule,
    R2Module,
    DevicesModule,
    InstallerModule,
    BullModule.forRoot({
      connection: redisConnection,
    }),
  ],
  controllers: [AppController],
  // AppThrottlerGuard, not ThrottlerGuard: identical everywhere except the four
  // aamarPay callback routes, which it keys on the transaction id rather than
  // the caller's IP (docs/lifecycle-hardening.md #8).
  providers: [AppService, { provide: APP_GUARD, useClass: AppThrottlerGuard }],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    // The list lives in guest-session.ts, next to the cookie it issues: which
    // routes may mint an identity is part of the identity design, not of module
    // wiring, and getting it wrong there rotates a paying guest's session out
    // from under them. See GUEST_SESSION_ROUTES (#7).
    consumer.apply(GuestSessionMiddleware).forRoutes(...GUEST_SESSION_ROUTES);
  }
}

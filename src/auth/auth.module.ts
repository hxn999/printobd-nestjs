import { forwardRef, Module } from '@nestjs/common';
import { JwtModule, JwtModuleOptions } from '@nestjs/jwt';
import { SignOptions } from 'jsonwebtoken';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { UserService } from 'src/user/user.service';
import { UserModule } from 'src/user/user.module';
import { PrismaModule } from '../prisma/prisma.module';
import { RefreshTokenService } from './refreshToken.service';
import { HttpModule } from '@nestjs/axios';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { AuthGuard } from './auth.guard';
import { PublicAuthGuard } from './public-auth.guard';
// SMTP disconnected — re-add to restore password reset emails.
// import { MailModule } from '../mail/mail.module';

import { RequirePermissionGuard } from './require-permission.guard';
import { GuestClaimService } from '../common/guest-claim.service';

@Module({
  imports: [
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      global: true,
      useFactory: (configService: ConfigService): JwtModuleOptions => {
        // No `||` fallbacks. A hardcoded default secret makes every token
        // forgeable by anyone who can read this repo, and the fallback only
        // ever fires in the case where you least want it to: a
        // misconfigured environment. Both keys are in REQUIRED, so
        // validateEnv() has already failed the boot if either is missing;
        // getOrThrow is the second line of defence if the config module is
        // ever refactored out from under this.
        const jwtSecret = configService.getOrThrow<string>('JWT_SECRET');
        const jwtExpiration = configService.getOrThrow<string>(
          'JWT_EXPIRATION_TIME',
        );

        return {
          secret: jwtSecret,
          signOptions: {
            expiresIn: jwtExpiration as any,
          } as SignOptions,
        };
      },
    }),
    forwardRef(() => UserModule),
    PrismaModule,
    HttpModule,
    ConfigModule,
    UserModule,
    // MailModule, // SMTP disconnected — re-add to restore password reset emails.
  ],
  controllers: [AuthController],
  providers: [
    AuthService,
    RefreshTokenService,
    GuestClaimService,
    // AuthGuard/PublicAuthGuard depend on PermissionsCacheService
    // (src/rbac/permissions-cache.service.ts) — no import needed here since
    // PermissionsCacheModule is @Global() and registered once in
    // AppModule.
    AuthGuard,
    PublicAuthGuard,
    RequirePermissionGuard,
  ],
  exports: [AuthGuard, PublicAuthGuard, RequirePermissionGuard],
})
export class AuthModule {}

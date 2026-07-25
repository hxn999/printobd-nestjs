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
import { MailModule } from '../mail/mail.module';

import { RequirePermissionGuard } from './require-permission.guard';

@Module({
  imports: [
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      global: true,
      useFactory: (configService: ConfigService): JwtModuleOptions => {
        const jwtSecret =
          configService.get<string>('JWT_SECRET') ||
          'your-default-jwt-secret-key-change-this-in-production';
        const jwtExpiration =
          configService.get<string>('JWT_EXPIRATION_TIME') || '1h';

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
    MailModule,
  ],
  controllers: [AuthController],
  providers: [
    AuthService,
    RefreshTokenService,
    AuthGuard,
    PublicAuthGuard,
    RequirePermissionGuard,
  ],
  exports: [AuthGuard, PublicAuthGuard, RequirePermissionGuard],
})
export class AuthModule {}

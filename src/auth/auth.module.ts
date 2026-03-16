import { forwardRef, Module } from '@nestjs/common';
import { JwtModule, JwtModuleOptions } from '@nestjs/jwt';
import { SignOptions } from 'jsonwebtoken';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { UserService } from 'src/user/user.service';
import { CaslAbilityFactory } from 'src/casl/casl-ability.factory/casl-ability.factory';
import { UserModule } from 'src/user/user.module';
import { PrismaModule } from '../prisma/prisma.module';
import { RefreshTokenService } from './refreshToken.service';
import { HttpModule } from '@nestjs/axios';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { AuthGuard } from './auth.guard';
import { PublicAuthGuard } from './public-auth.guard';
import { RolesGuard } from './roles.guard';
import { CaslModule } from 'src/casl/casl.module';


@Module({
  imports: [
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      global: true,
      useFactory: (configService: ConfigService): JwtModuleOptions => {
        const jwtSecret = configService.get<string>('JWT_SECRET') ||
          'your-default-jwt-secret-key-change-this-in-production';
        const jwtExpiration = (configService.get<string>('JWT_EXPIRATION_TIME') || '1h') as string;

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
    CaslModule,
    UserModule
  ],
  controllers: [AuthController],
  providers: [AuthService, RefreshTokenService, AuthGuard, PublicAuthGuard, RolesGuard],
  exports: [AuthGuard, PublicAuthGuard, RolesGuard]
})
export class AuthModule { }

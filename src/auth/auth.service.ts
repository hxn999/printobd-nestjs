import {
  BadRequestException,
  Injectable,
  Logger,
  NotAcceptableException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { UserService } from '../user/user.service';
import * as bcrypt from 'bcrypt';
import { JwtService } from '@nestjs/jwt';
import { RefreshTokenService } from './refreshToken.service';
import { Request, Response } from 'express';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { MailService } from '../mail/mail.service';
import { PasswordChangeDto } from './dto/passwordChangeDto';
import * as crypto from 'crypto';

export type UserPayload = {
  id: number;
  permissions: string[];
};

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly isProduction: boolean;

  constructor(
    private userService: UserService,
    private jwtService: JwtService,
    private refreshTokenService: RefreshTokenService,
    private configService: ConfigService,
    private prisma: PrismaService,
    private mailService: MailService,
  ) {
    this.isProduction =
      this.configService.get<string>('NODE_ENV') === 'production';
  }

  private getCookieOptions(expires?: Date) {
    const baseOptions: any = {
      httpOnly: true,
      path: '/',
    };

    if (this.isProduction) {
      return {
        ...baseOptions,
        secure: true,
        sameSite: 'lax' as const,
        domain: '.miskbd.com',
        expires,
      };
    } else {
      return {
        ...baseOptions,
        secure: false,
        sameSite: 'lax' as const,
        expires,
      };
    }
  }

  async login(email: string, password: string, res: Response): Promise<any> {
    try {
      this.logger.log(`Login attempt for email: ${email}`);
      const foundUser = await this.userService.findByEmail(email);

      if (!foundUser) {
        this.logger.warn(`Login failed: User not found for email: ${email}`);
        throw new NotFoundException('User account does not exists!');
      }

      const isPasswordMatched = await bcrypt.compare(
        password,
        foundUser.password,
      );

      if (!isPasswordMatched) {
        this.logger.warn(`Login failed: Wrong password for email: ${email}`);
        throw new NotAcceptableException('Wrong credentials!');
      }

      const permissions = await this.userService.getUserPermissions(
        foundUser.id,
      );

      const payload: UserPayload = {
        id: foundUser.id,
        permissions,
      };

      const accessToken = await this.jwtService.signAsync(payload);
      const { cookieValue, expiresAt } =
        await this.refreshTokenService.createToken(foundUser.id);

      res.cookie(
        'refresh_token',
        cookieValue,
        this.getCookieOptions(expiresAt),
      );

      const accessTokenExpiry = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes
      res.cookie(
        'accessToken',
        accessToken,
        this.getCookieOptions(accessTokenExpiry),
      );

      this.logger.log(`Login successful for user ID: ${foundUser.id}`);
      return res.status(200).json({
        user: {
          name: foundUser.fullName,
          email: foundUser.email,
        },
      });
    } catch (error: any) {
      this.logger.error(`Login error: ${error.message}`);
      throw new BadRequestException(error.message);
    }
  }

  async logout(req: Request, res: Response): Promise<any> {
    this.logger.log(`Logout attempt`);
    const token = req.cookies['refresh_token'];

    if (token) {
      const [idStr] = token.split('.');
      await this.refreshTokenService.revoke(idStr);
      res.clearCookie('refresh_token', this.getCookieOptions());
    }

    res.clearCookie('accessToken', this.getCookieOptions());
    this.logger.log(`Logged out successfully`);
    res.json({ message: 'Logged out successfully' }).send();
  }

  async refreshAccessToken(req: Request, res: Response) {
    this.logger.log(`Access token refresh attempt`);
    const token = req.cookies['refresh_token'];
    if (!token) {
      this.logger.warn(`Access token refresh failed: No refresh token present`);
      throw new UnauthorizedException('No refresh token');
    }

    try {
      const { cookieValue, expiresAt, userId } =
        await this.refreshTokenService.validateAndRotate(token);

      const permissions = await this.userService.getUserPermissions(userId);

      const payload: UserPayload = {
        id: userId,
        permissions,
      };

      const newAccessToken = await this.jwtService.signAsync(payload);

      res.cookie(
        'refresh_token',
        cookieValue,
        this.getCookieOptions(expiresAt),
      );

      const accessTokenExpiry = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes
      res.cookie(
        'accessToken',
        newAccessToken,
        this.getCookieOptions(accessTokenExpiry),
      );

      this.logger.log(
        `Access token refreshed successfully for user ID: ${userId}`,
      );
      return res
        .status(200)
        .json({ message: 'Access token refreshed successfully' });
    } catch (err: any) {
      this.logger.warn(`Access token refresh failed: ${err.message}`);
      throw new UnauthorizedException(err.message);
    }
  }

  async getCurrentUser(userId: number): Promise<any> {
    this.logger.log(`Fetch current user details for user ID: ${userId}`);
    const user = await this.userService.findOne(userId);

    if (!user) {
      this.logger.warn(
        `Fetch current user details failed: User not found for user ID: ${userId}`,
      );
      throw new NotFoundException('User not found');
    }

    const permissions = await this.userService.getUserPermissions(userId);

    // Return public user information (exclude password)
    return {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      isActive: user.isActive,
      permissions,
    };
  }

  async changePassword(userId: number, dto: PasswordChangeDto): Promise<any> {
    this.logger.log(`Password change attempt for user ID: ${userId}`);
    const user = await this.userService.findOne(userId);
    if (!user) throw new NotFoundException('User not found');

    const isMatched = await bcrypt.compare(dto.prevPassword, user.password as string);
    if (!isMatched) throw new BadRequestException('Incorrect old password');

    const newHashedPassword = await bcrypt.hash(dto.newPassword, 10);
    // Cast to any to bypass the typed DTO expecting other optional fields if any issues
    await this.userService.update(userId, { password: newHashedPassword } as any);
    
    this.logger.log(`Password changed successfully for user ID: ${userId}`);
    return { message: 'Password changed successfully' };
  }

  async forgotPassword(email: string): Promise<any> {
    this.logger.log(`Forgot password attempt for email: ${email}`);
    const user = await this.userService.findByEmail(email);
    if (!user) {
      this.logger.warn(`Forgot password: User not found for email: ${email}`);
      return { message: 'If this email is registered, a password reset link has been sent.' };
    }

    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 mins

    await this.prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        tokenHash,
        expiresAt,
      },
    });

    await this.mailService.sendPasswordResetEmail(user.email, token);

    return { message: 'If this email is registered, a password reset link has been sent.' };
  }

  async resetPassword(token: string, newPassword: string): Promise<any> {
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    
    const resetToken = await this.prisma.passwordResetToken.findFirst({
      where: {
        tokenHash,
        expiresAt: {
          gt: new Date(),
        },
      },
    });

    if (!resetToken) {
      this.logger.warn('Reset password failed: Invalid or expired token');
      throw new BadRequestException('Invalid or expired password reset token');
    }

    const newHashedPassword = await bcrypt.hash(newPassword, 10);
    await this.userService.update(resetToken.userId, { password: newHashedPassword } as any);

    await this.prisma.passwordResetToken.deleteMany({
      where: { userId: resetToken.userId },
    });

    this.logger.log(`Password successfully reset for user ID: ${resetToken.userId}`);
    return { message: 'Password has been successfully reset' };
  }
}

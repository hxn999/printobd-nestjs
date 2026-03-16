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

export type UserPayload = {
  roles: string[];
  id: number;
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
  ) {
    this.isProduction = this.configService.get<string>('NODE_ENV') === 'production';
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

      const isPasswordMatched = await bcrypt.compare(password, foundUser.password);

      if (!isPasswordMatched) {
        this.logger.warn(`Login failed: Wrong password for email: ${email}`);
        throw new NotAcceptableException('Wrong credentials!');
      }

      // Safe check for roles, they might be undefined if not populated correctly by some mock code
      const rolesArray = Array.isArray((foundUser as any).roles) 
        ? (foundUser as any).roles.map((r: any) => r.roleId) 
        : [];

      const payload: UserPayload = {
        roles: rolesArray,
        id: foundUser.id,
      };

      const accessToken = await this.jwtService.signAsync(payload);
      const { cookieValue, expiresAt } = await this.refreshTokenService.createToken(foundUser.id);

      res.cookie('refresh_token', cookieValue, this.getCookieOptions(expiresAt));

      const accessTokenExpiry = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes
      res.cookie('accessToken', accessToken, this.getCookieOptions(accessTokenExpiry));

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
      const { cookieValue, expiresAt, userId } = await this.refreshTokenService.validateAndRotate(token);
      const foundUser = await this.userService.findOne(userId);
      
      const rolesArray = Array.isArray((foundUser as any).roles) 
        ? (foundUser as any).roles.map((r: any) => r.roleId) 
        : [];

      const payload: UserPayload = {
        id: userId,
        roles: rolesArray,
      };
      
      const newAccessToken = await this.jwtService.signAsync(payload);

      res.cookie('refresh_token', cookieValue, this.getCookieOptions(expiresAt));

      const accessTokenExpiry = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes
      res.cookie('accessToken', newAccessToken, this.getCookieOptions(accessTokenExpiry));

      this.logger.log(`Access token refreshed successfully for user ID: ${userId}`);
      return res.status(200).json({ message: 'Access token refreshed successfully' });
    } catch(err: any) {
      this.logger.warn(`Access token refresh failed: ${err.message}`);
      throw new UnauthorizedException(err.message);
    }
  }

  async getCurrentUser(userId: number): Promise<any> {
    this.logger.log(`Fetch current user details for user ID: ${userId}`);
    const user = await this.userService.findOne(userId);

    if (!user) {
      this.logger.warn(`Fetch current user details failed: User not found for user ID: ${userId}`);
      throw new NotFoundException('User not found');
    }
    
    const rolesArray = Array.isArray((user as any).roles) 
      ? (user as any).roles.map((r: any) => r.roleId) 
      : [];

    // Return public user information (exclude password)
    return {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      isActive: user.isActive,
      roles: rolesArray,
    };
  }
}

import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { AuthService } from './auth.service';
import { Request, Response } from 'express';
import { SigninDto } from './dto/signinDto';
import { PassresetDto } from './dto/passResetDto';
import { PasswordChangeDto } from './dto/passwordChangeDto';
import { ForgotPasswordDto } from './dto/forgotPasswordDto';
import { GoogleLoginDto } from './dto/googleLoginDto';
import { AuthGuard } from './auth.guard';
// import { User } from 'src/user/schemas/user.schema';
import { AuthenticatedUser } from './auth.service';
import { Throttle } from '@nestjs/throttler';

export type RequestWithAuth = Request & { user: AuthenticatedUser };

@Controller('auth')
export class AuthController {
  constructor(private authService: AuthService) {}

  @Post('login')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async login(
    @Res() res: Response,
    @Body() credentials: SigninDto,
    @Req() req: Request,
  ) {
    // `req` carries the guest cookie, which is what lets a successful sign-in
    // claim the orders placed before it — see GuestClaimService.
    return this.authService.login(
      credentials.email,
      credentials.password,
      res,
      req,
    );
  }

  @Delete('logout')
  async logOut(@Req() req: Request, @Res() res: Response) {
    return this.authService.logout(req, res);
  }

  @Post('refresh')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async refreshAccessToken(@Req() req: Request, @Res() res: Response) {
    return this.authService.refreshAccessToken(req, res);
  }

  @Get('me')
  @UseGuards(AuthGuard)
  async getCurrentUser(@Req() req: RequestWithAuth) {
    if (!req.user || !req.user.id) {
      throw new BadRequestException('User ID is missing from request');
    }

    const user = await this.authService.getCurrentUser(req.user.id);
    return user;
  }

  @Post('change-password')
  @UseGuards(AuthGuard)
  async changePassword(
    @Req() req: RequestWithAuth,
    @Body() dto: PasswordChangeDto,
  ) {
    if (!req.user || !req.user.id) {
      throw new BadRequestException('User ID is missing from request');
    }
    return this.authService.changePassword(req.user.id, dto);
  }

  @Post('forgot-password')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async forgotPassword(@Body() dto: ForgotPasswordDto) {
    return this.authService.forgotPassword(dto.email);
  }

  @Post('reset-password')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async resetPassword(@Body() dto: PassresetDto) {
    return this.authService.resetPassword(dto.token, dto.password);
  }

  @Post('google')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async googleLogin(
    @Res() res: Response,
    @Body() dto: GoogleLoginDto,
    @Req() req: Request,
  ) {
    return this.authService.googleLogin(dto.idToken, res, req);
  }
}

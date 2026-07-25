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
  Query,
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
import { AuthGuard } from './auth.guard';
// import { User } from 'src/user/schemas/user.schema';
import { UserPayload } from './auth.service';

export type RequestWithAuth = Request & { user: UserPayload };

@Controller('auth')
export class AuthController {
  constructor(private authService: AuthService) {}

  @Post('login')
  async login(@Res() res: Response, @Body() credentials: SigninDto) {
   
    return this.authService.login(credentials.email, credentials.password, res);
  }

  @Delete('logout')
  async logOut(@Req() req: Request, @Res() res: Response) {
    return this.authService.logout(req, res);
  }

  @Post('refresh')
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
  async forgotPassword(@Body() dto: ForgotPasswordDto) {
    return this.authService.forgotPassword(dto.email);
  }

  @Post('reset-password')
  async resetPassword(
    @Query('token') token: string,
    @Body() dto: PassresetDto,
  ) {
    if (!token) throw new BadRequestException('Token is required');
    return this.authService.resetPassword(token, dto.password);
  }
}

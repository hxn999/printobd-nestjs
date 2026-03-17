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
// import { CreateUserDto } from 'src/user/dto/createUserDto';
import { PassresetDto } from './dto/passResetDto';
import { PasswordChangeDto } from './dto/passwordChangeDto';
import { AuthGuard } from './auth.guard';
// import { User } from 'src/user/schemas/user.schema';
import { UserPayload } from './auth.service';

export type RequestWithAuth = Request & { user: UserPayload };

@Controller('auth')
export class AuthController {
  constructor(private authService: AuthService) {}

  @Post('login')
  async login(@Res() res: Response, @Body() credentials: SigninDto) {
    const identifier: string | undefined = credentials.email
      ? credentials.email
      : credentials.phone;
    if (!identifier) throw new BadRequestException();
    return this.authService.login(identifier, credentials.password, res);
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
}

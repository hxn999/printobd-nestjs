import { Controller, Get, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { AppService } from './app.service';
import { generateCsrfToken } from './common/csrf';

@Controller()
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Get()
  getHello(): string {
    return this.appService.getHello();
  }

  /**
   * Hands the frontend a CSRF token bound to whichever identity cookie is
   * currently present (docs/hardening-plan.md #15). Safe to call on every
   * page load and after login/refresh/logout: it reissues automatically
   * once the caller's identity cookie no longer matches the one the
   * previous token was minted under, so there is no separate "am I stale"
   * check the caller needs to do.
   */
  @Get('csrf-token')
  getCsrfToken(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): { csrfToken: string } {
    return { csrfToken: generateCsrfToken(req, res) };
  }
}

import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';
import { AuthenticatedUser, UserPayload } from './auth.service';
import { PermissionsCacheService } from '../rbac/permissions-cache.service';

@Injectable()
export class PublicAuthGuard implements CanActivate {
  constructor(
    private jwtService: JwtService,
    private permissionsCacheService: PermissionsCacheService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request: Request = context.switchToHttp().getRequest();
    const token = this.extractTokenFromHeader(request);
    if (!token) {
      return true;
    }

    let payload: UserPayload;
    try {
      payload = await this.jwtService.verifyAsync(token);
    } catch {
      // An absent or expired token is the normal case on these routes: the
      // caller is simply a guest.
      return true;
    }

    // Outside the try, for the same reason as AuthGuard: a Redis or Postgres
    // failure in the permission lookup used to be swallowed here and the
    // request continued as *anonymous*, so a signed-in user's own orders and
    // uploads quietly vanished from the response — "it logged me out" as seen
    // from the dashboard, with a 200 in the access log. A broken dependency is
    // a 5xx.
    const permissions = await this.permissionsCacheService.getPermissions(
      payload.id,
    );
    const user: AuthenticatedUser = { ...payload, permissions };
    request['user'] = user;

    return true;
  }

  private extractTokenFromHeader(request: Request): string | undefined {
    return request.cookies?.accessToken;
  }
}

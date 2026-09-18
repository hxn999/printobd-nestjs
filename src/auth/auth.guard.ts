import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';
import { AuthenticatedUser, UserPayload } from './auth.service';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY } from './decorators/public-route.decorator';
import { PermissionsCacheService } from '../rbac/permissions-cache.service';

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private jwtService: JwtService,
    private reflector: Reflector,
    private permissionsCacheService: PermissionsCacheService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true; // Skip authentication
    }
    const request: Request = context.switchToHttp().getRequest();
    const token = this.extractTokenFromHeader(request);
    if (!token) {
      throw new UnauthorizedException('Access token is missing');
    }

    let payload: UserPayload;
    try {
      payload = await this.jwtService.verifyAsync(token);
    } catch {
      throw new UnauthorizedException('Invalid or expired token');
    }

    // Deliberately OUTSIDE the try above. The token only carries role names,
    // so the current permission set is resolved here from the DB (via a
    // short-TTL cache) — and that lookup can fail for reasons that have
    // nothing to do with the caller's credentials: Redis unreachable, the
    // Postgres fallback in PermissionsCacheService.getPermissions throwing.
    // Inside the try those became `401 Invalid or expired token`, which is
    // indistinguishable from an expired access token: the client refreshed
    // (successfully), retried, got the same 401, concluded the session was
    // dead and bounced the user to the login screen. An infrastructure fault
    // must surface as a 5xx, not as a logout.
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

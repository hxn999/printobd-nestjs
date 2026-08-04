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

    try {
      const payload: UserPayload = await this.jwtService.verifyAsync(token);
      // The token only carries role names; resolve the current permission
      // set from the DB (via a short-TTL cache) so revoked/changed
      // permissions apply within that TTL instead of only once the access
      // token expires.
      const permissions = await this.permissionsCacheService.getPermissions(
        payload.id,
      );
      const user: AuthenticatedUser = { ...payload, permissions };
      request['user'] = user;
    } catch {
      if (isPublic) {
        return true; // Skip authentication
      }
      throw new UnauthorizedException('Invalid or expired token');
    }
    return true;
  }

  private extractTokenFromHeader(request: Request): string | undefined {
    return request.cookies?.accessToken;
  }
}

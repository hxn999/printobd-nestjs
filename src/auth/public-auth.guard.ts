import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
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

    try {
      const payload: UserPayload = await this.jwtService.verifyAsync(token);
      const permissions = await this.permissionsCacheService.getPermissions(
        payload.id,
      );
      const user: AuthenticatedUser = { ...payload, permissions };
      request['user'] = user;
    } catch {
      return true;
    }
    return true;
  }

  private extractTokenFromHeader(request: Request): string | undefined {
    return request.cookies?.accessToken;
  }
}

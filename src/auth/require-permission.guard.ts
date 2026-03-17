import {
  CanActivate,
  ExecutionContext,
  Injectable,
  ForbiddenException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PERMISSIONS_KEY } from './decorators/require-permissions.decorator';
import { UserPayload } from './auth.service';
import { IS_PUBLIC_KEY } from './decorators/public-route.decorator';

@Injectable()
export class RequirePermissionGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
     context.getHandler(),
     context.getClass(),
   ]);
   if (isPublic) {
     return true; // Skip authentication
   }
    const requiredPermissions = this.reflector.getAllAndOverride<string[]>(
      PERMISSIONS_KEY,
      [context.getHandler(), context.getClass()],
    );


    if (!requiredPermissions || requiredPermissions.length === 0) {
      return true;
    }

    const { user } = context.switchToHttp().getRequest<{ user: UserPayload }>();

    if (!user || !user.permissions) {
      throw new ForbiddenException('User permissions not found');
    }

    const hasPermission = requiredPermissions.every((permission) => {
      if (user.permissions.includes(permission)) return true;
      
      // If the permission is X_R or X_W, and the user has X_RW, allow access
      if (permission.includes('_')) {
        const [base, type] = permission.split('_');
        if (type === 'R' || type === 'W') {
          return user.permissions.includes(`${base}_RW`);
        }
      }
      
      return false;
    });

    if (!hasPermission) {
      throw new ForbiddenException('Insufficient permissions');
    }

    return true;
  }
}

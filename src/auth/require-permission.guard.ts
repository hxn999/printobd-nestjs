import {
  CanActivate,
  ExecutionContext,
  Injectable,
  ForbiddenException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PERMISSIONS_KEY } from './decorators/require-permissions.decorator';
import { AuthenticatedUser } from './auth.service';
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

    const { user } = context.switchToHttp().getRequest<{ user: AuthenticatedUser }>();

    if (!user || !user.permissions) {
      throw new ForbiddenException('User permissions not found');
    }

    const hasPermission = requiredPermissions.every((permission) => {
      if (user.permissions.includes(permission)) return true;

      // If the permission is X_READ or X_WRITE, and the user has
      // X_READ_WRITE, allow access.
      //
      // Split on the *last* underscore, not the first. `split('_')` read
      // `PRINT_ORDER_READ` as base `PRINT`, type `ORDER_READ` — the suffix
      // check then failed and a holder of `PRINT_ORDER_READ_WRITE` was
      // denied their own read. Verbose module names like `PRINT_ORDER` have
      // multiple underscores, which is exactly why this matters.
      const lastUnderscore = permission.lastIndexOf('_');
      if (lastUnderscore > 0) {
        const base = permission.slice(0, lastUnderscore);
        const type = permission.slice(lastUnderscore + 1);
        if (type === 'READ' || type === 'WRITE') {
          return user.permissions.includes(`${base}_READ_WRITE`);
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

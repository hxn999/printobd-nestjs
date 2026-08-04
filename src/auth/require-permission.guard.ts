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

      // If the permission is X_R or X_W, and the user has X_RW, allow access.
      //
      // Split on the *last* underscore, not the first. `split('_')` read
      // `PRINT_JOB_R` as base `PRINT`, type `JOB` — the suffix check then
      // failed and a holder of `PRINT_JOB_RW` was denied their own read. No
      // seeded code has two underscores today, which is exactly why this
      // would have shipped silently the day one did.
      const lastUnderscore = permission.lastIndexOf('_');
      if (lastUnderscore > 0) {
        const base = permission.slice(0, lastUnderscore);
        const type = permission.slice(lastUnderscore + 1);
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

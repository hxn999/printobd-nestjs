import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { timingSafeEqual } from 'crypto';
import { Request } from 'express';

/**
 * Authenticates CI, and only CI, for release *registration*.
 *
 * A separate credential from the session cookie on purpose. Registration is
 * machine-to-machine and happens on every build; promotion is a human decision
 * about which code the unattended fleet runs next. Sharing one credential
 * between them would mean anyone who could trigger a build could ship to the
 * fleet — see ReleaseController, where promotion is gated on an RBAC permission
 * this token deliberately cannot satisfy.
 */
@Injectable()
export class ReleaseRegistryTokenGuard implements CanActivate {
  private readonly logger = new Logger(ReleaseRegistryTokenGuard.name);

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    const header = request.headers.authorization ?? '';
    const presented = header.startsWith('Bearer ')
      ? header.slice(7).trim()
      : '';

    const expected = process.env.RELEASE_REGISTRY_TOKEN?.trim() ?? '';
    if (!expected) {
      // env.validation.ts requires this key at boot, so an empty value here
      // means someone edited the environment of a running container. Refuse
      // rather than accepting an empty bearer token.
      this.logger.error('RELEASE_REGISTRY_TOKEN is not configured');
      throw new UnauthorizedException('Invalid release registry token');
    }

    if (!this.matches(presented, expected)) {
      throw new UnauthorizedException('Invalid release registry token');
    }

    return true;
  }

  /**
   * Constant-time compare. The length check leaks only the length, which is not
   * secret; `timingSafeEqual` throws on mismatched buffer sizes, so it has to
   * happen first either way.
   */
  private matches(presented: string, expected: string): boolean {
    const a = Buffer.from(presented);
    const b = Buffer.from(expected);
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }
}

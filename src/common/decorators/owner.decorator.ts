import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { Request } from 'express';
import { OwnerContext } from '../owner-context';
import { GUEST_SESSION_COOKIE, isServerIssuedAnonId } from '../guest-session';

/**
 * Single source of truth for "who owns this request".
 *
 * Deliberately the ONLY place that decides where an identity may come from, so
 * hardening the guest-session mechanism (docs/hardening-plan.md #7) was a change
 * to this file rather than to every controller.
 *
 * - `userId` — from `request.user`, which only an auth guard populates after
 *   verifying the JWT signature.
 * - `anonId` — from the httpOnly guest-session cookie only, and only when it has
 *   the server-issued shape. The `?anonId=` query fallback that used to sit here
 *   is gone: a value a caller can put in a URL is a value a caller can put
 *   *someone else's* value into, which was #7.
 *
 * A request body is never consulted.
 */
export const Owner = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): OwnerContext => {
    const request = ctx.switchToHttp().getRequest<
      Request & { user?: { id?: number } }
    >();

    const cookieAnonId = request.cookies?.[GUEST_SESSION_COOKIE];

    return {
      userId: request.user?.id ?? null,
      anonId: isServerIssuedAnonId(cookieAnonId) ? cookieAnonId : null,
    };
  },
);

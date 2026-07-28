import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import {
  GUEST_SESSION_COOKIE,
  generateAnonId,
  guestSessionCookieOptions,
  isServerIssuedAnonId,
} from './guest-session';

/**
 * Issues the guest session so that no request handler ever has to (#7).
 *
 * Runs before guards, so `@Owner()` can read the cookie off `request.cookies`
 * whether it arrived with the request or was minted a microsecond ago — the
 * first upload of a brand-new visitor works without a round trip.
 *
 * A value that is not in the server-issued shape is replaced rather than
 * honoured. That is what retires the old client-generated ids: they were the
 * guessable thing, and continuing to accept them would leave the hole open for
 * as long as any browser still held one.
 *
 * Applied only to the routes that can be guest-owned (see AppModule); there is
 * no reason to hand a tracking cookie to callers of /health.
 */
@Injectable()
export class GuestSessionMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction): void {
    const existing = req.cookies?.[GUEST_SESSION_COOKIE];
    if (isServerIssuedAnonId(existing)) {
      return next();
    }

    const anonId = generateAnonId();
    // Write it back onto the request too — the handler for *this* request must
    // see the same id the response is setting, or a first-time create would be
    // stored under an id the client never gets told about.
    req.cookies = { ...(req.cookies ?? {}), [GUEST_SESSION_COOKIE]: anonId };
    res.cookie(GUEST_SESSION_COOKIE, anonId, guestSessionCookieOptions());

    next();
  }
}

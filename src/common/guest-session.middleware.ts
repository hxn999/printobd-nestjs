import { Injectable, Logger, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import {
  GUEST_SESSION_COOKIE,
  anonIdFingerprint,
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
 * Applied only to GUEST_SESSION_ROUTES (guest-session.ts). Read the rule there
 * before adding a route: minting attaches `Set-Cookie` to whatever response this
 * request produces, so a route that can be entered *without* cookies — a gateway
 * callback, anything reached by a cross-site POST — hands a new identity to a
 * caller who already had one. On /payments/success that redirect carried the new
 * anonId straight back to the browser and cost the payer their own order.
 */
@Injectable()
export class GuestSessionMiddleware implements NestMiddleware {
  private readonly logger = new Logger(GuestSessionMiddleware.name);

  use(req: Request, res: Response, next: NextFunction): void {
    const endpoint = `${req.method} ${req.originalUrl}`;
    const existing = req.cookies?.[GUEST_SESSION_COOKIE];

    if (isServerIssuedAnonId(existing)) {
      // Debug, not log: this is every request from every returning guest, and
      // at `log` level it would bury the mint lines below in its own noise.
      this.logger.debug(
        `${endpoint} — kept guest session ${anonIdFingerprint(existing)}`,
      );
      return next();
    }

    const anonId = generateAnonId();
    // Write it back onto the request too — the handler for *this* request must
    // see the same id the response is setting, or a first-time create would be
    // stored under an id the client never gets told about.
    req.cookies = { ...(req.cookies ?? {}), [GUEST_SESSION_COOKIE]: anonId };
    res.cookie(GUEST_SESSION_COOKIE, anonId, guestSessionCookieOptions());

    // The line that would have caught the /payments/success incident on day one,
    // so it carries the three things that told the story: which endpoint minted,
    // *why* it decided it had to, and whether the caller looked like a browser
    // that simply could not send its cookie.
    //
    // `cookieNames` and not the values: everything in that jar is a credential.
    // The rejected value is reported by length alone for the same reason, plus
    // it is attacker-controlled and does not belong in a log line verbatim.
    const rejected =
      typeof existing === 'string'
        ? `${existing.length} chars`
        : (typeof existing as string);
    const reason =
      existing === undefined
        ? 'no anonId cookie presented'
        : `presented anonId rejected (not server-issued, ${rejected})`;
    const cookieNames = Object.keys(req.cookies ?? {}).filter(
      (name) => name !== GUEST_SESSION_COOKIE,
    );

    this.logger.log(
      `${endpoint} — issued guest session ${anonIdFingerprint(anonId)}: ${reason}; ` +
        `other cookies: [${cookieNames.join(', ')}]; ` +
        `sec-fetch-site: ${req.headers['sec-fetch-site'] ?? 'absent'}`,
    );

    next();
  }
}

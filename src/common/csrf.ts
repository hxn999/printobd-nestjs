import { doubleCsrf } from 'csrf-csrf';
import type { CookieOptions, Request } from 'express';
import { withApiPrefix } from './api-prefix';
import { INSTALLER_REQUEST_PATH } from '../installer/installer.constants';
import { PAYMENT_CALLBACK_PATHS } from '../payments/payment-callback.paths';

/**
 * CSRF protection (docs/hardening-plan.md #15).
 *
 * Every authenticated route reads its identity from a cookie — `accessToken`
 * for a signed-in user (auth.guard.ts), `anonId` for a guest (#7) — and
 * `sameSite: 'lax'` on those cookies stops a cross-site *form* POST but
 * nothing guarantees every client respects it, and it does nothing for a
 * cross-site GET-that-mutates. This adds a per-session token an attacker's
 * page can neither read (the cookie half is httpOnly) nor predict (HMAC'd
 * with a server-only secret), using the double-submit pattern: `GET
 * /csrf-token` hands the raw token to the frontend in the JSON body while
 * setting a matching httpOnly cookie; the frontend echoes the token back via
 * the `x-csrf-token` header on every state-changing request.
 */

function csrfCookieOptions(): CookieOptions {
  const domain = process.env.COOKIE_DOMAIN?.trim();
  // See AuthService's constructor (#27): gating on NODE_ENV === 'production'
  // alone missed deployed-but-non-prod stacks (real HTTPS, real subdomains,
  // e.g. the dev sandbox) that still need secure + domain cookies. Presence
  // of COOKIE_DOMAIN is what actually signals "deployed", not NODE_ENV.
  const isDeployed = process.env.NODE_ENV === 'production' || Boolean(domain);

  return {
    httpOnly: true,
    path: '/',
    sameSite: 'lax',
    secure: isDeployed,
    ...(isDeployed && domain ? { domain } : {}),
  };
}

/**
 * aamarPay's callback routes are hit by the gateway/browser redirect, never
 * by our own frontend's JS, so they can never carry a token we issued them.
 * That is not a CSRF hole: #8/#9 already treat every field in that POST body
 * as untrusted and settle nothing without a server-to-server verification, so
 * an attacker replaying or forging the callback gains nothing a CSRF token
 * would have stopped.
 *
 * These are `req.path` values, so they must carry the global prefix (#36).
 * They did not, once, and every aamarPay callback was refused with `invalid
 * csrf token` — see api-prefix.ts. `withApiPrefix` is what keeps the two in
 * step; the smoke test asserts it against a running container, because a unit
 * test that builds its own paths would agree with whatever this file believes.
 */
export const CSRF_EXEMPT_PATHS = new Set([
  // The gated installer download, and the one entry here that is NOT prefixed:
  // the route is excluded from the global prefix in main.ts because the
  // published one-liner has no `/api` in it.
  //
  // The exemption is not about convenience. This middleware runs before routing
  // and answers a rejected request with JSON; the installer route's entire
  // contract is that every response it can produce is valid bash, because the
  // documented one-liner pipes into `sudo bash` and people drop curl's `-f`.
  // Without this line, `POST /installer.sh` returns a JSON body that bash then
  // tries to execute as root. See installer/installer-script.filter.ts.
  INSTALLER_REQUEST_PATH,

  // The aamarPay callbacks. Shared with AppThrottlerGuard, which keys the same
  // four routes on the transaction rather than the caller's IP (#8) — one list,
  // so the two cannot drift.
  ...PAYMENT_CALLBACK_PATHS,

  ...[
    // Release registration (devices/release.controller.ts#register). Called by
    // CI with a bearer token and no cookies at all, so there is no ambient
    // credential for a cross-site request to ride on — which is the only thing
    // CSRF protects. Without the exemption the route is simply unusable: a
    // token-authenticated caller can never obtain a token bound to a session it
    // does not have.
    //
    // Both slash forms, because these are matched against `req.path` verbatim
    // and the documented contract writes the path with a trailing slash. Nest's
    // own routing treats the two as one; this Set does not.
    //
    // Note what is deliberately NOT here: `PATCH /devices/releases/:version`.
    // Promotion is cookie-authenticated, so it is exactly the kind of route
    // CSRF exists for — an admin visiting a hostile page must not be able to
    // ship a release to the fleet by accident.
    '/devices/releases',
    '/devices/releases/',
  ].map(withApiPrefix),
]);

function isCsrfExempt(req: Request): boolean {
  // Exact match, not a prefix: `/payments/fail`.startsWith would also swallow
  // a future `/payments/failsafe`-shaped route.
  return CSRF_EXEMPT_PATHS.has(req.path);
}

export const { doubleCsrfProtection, generateCsrfToken } = doubleCsrf({
  getSecret: () => process.env.CSRF_SECRET as string,
  // Binds the token to whichever identity cookie the caller presents. A
  // token minted before login (identifier `''`) or under a now-rotated
  // accessToken stops validating the instant the identity changes — by
  // design, per the library's session-rotation guidance — which is why
  // `GET /csrf-token` self-heals: it reissues a fresh token whenever the
  // current identifier no longer matches the one the cookie was minted
  // under, rather than requiring the caller to know it needs one.
  getSessionIdentifier: (req) =>
    req.cookies?.accessToken ?? req.cookies?.anonId ?? '',
  cookieName: 'csrfToken',
  cookieOptions: csrfCookieOptions(),
  skipCsrfProtection: isCsrfExempt,
});

import { doubleCsrf } from 'csrf-csrf';
import type { CookieOptions, Request } from 'express';
import { withApiPrefix } from './api-prefix';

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
export const CSRF_EXEMPT_PATHS = new Set(
  [
    '/payments/success',
    '/payments/fail',
    '/payments/cancel',
    '/payments/ipn',
  ].map(withApiPrefix),
);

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

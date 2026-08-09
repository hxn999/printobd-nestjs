import { createHash, randomBytes } from 'crypto';
import { RequestMethod } from '@nestjs/common';
import type { RouteInfo } from '@nestjs/common/interfaces';
import type { CookieOptions } from 'express';

/**
 * The guest session — how someone who is not signed in owns an upload or an
 * order (docs/hardening-plan.md #7).
 *
 * It used to be a client-supplied `anonId`: sent in the request body on create
 * and in the `?anonId=` query on read, with no guard anywhere. Anything the
 * client can name, the client can name for *somebody else* — so guessing or
 * brute-forcing an anonId read another person's orders, prints and file URLs.
 *
 * The value is now minted server-side from 32 bytes of CSPRNG entropy and lives
 * only in an httpOnly cookie: the browser cannot read it, script on a compromised
 * page cannot exfiltrate it, and it never appears in a URL, an access log or a
 * `Referer` header.
 */
export const GUEST_SESSION_COOKIE = 'anonId';

/**
 * The routes GuestSessionMiddleware runs on — the ones that can legitimately be
 * owned by a guest. Everything else stays cookie-free; there is no reason to
 * hand a tracking cookie to callers of /health.
 *
 * THE RULE, learned the expensive way: a route that can be *entered without
 * cookies* must never appear here. Minting writes `Set-Cookie` onto whatever
 * response that request produces, so a caller who had an identity but could not
 * present it gets handed a different one.
 *
 * That is why this says `payments/init` and not `payments`. aamarPay returns the
 * customer by POSTing to `/payments/success` (payments.service.ts#createPaymentSession),
 * a cross-site top-level POST — and the guest cookie is SameSite=Lax, so the
 * browser sends nothing. The middleware saw an absent cookie, minted a fresh id,
 * and Express attached it to the 302 the browser was about to follow. Paying for
 * an order therefore *rotated the payer's identity*: the order still carried the
 * old anonId, so `my-prints` came back empty, `payments/init` 404'd on their own
 * order, every earlier guest order was orphaned with it, and GuestClaimService
 * could no longer rescue any of them at next sign-in.
 *
 * `init` is also the only payments route that reads `@Owner()`. The callbacks
 * identify their work by `tran_id` and settle it against the gateway's own
 * record, so they need no identity at all — which is the same reason they are
 * CSRF-exempt (csrf.ts).
 *
 * Nest applies the global `api` prefix to these paths itself; see api-prefix.ts
 * for the one place that has to add it by hand.
 */
export const GUEST_SESSION_ROUTES: (string | RouteInfo)[] = [
  'file-process',
  'print',
  'print-order',
  { path: 'payments/init', method: RequestMethod.POST },
];

/** 32 bytes → 256 bits → 43 base64url characters. */
const GUEST_ID_BYTES = 32;
const GUEST_ID_LENGTH = 43;

/** Long enough that a guest cart survives a browser restart. */
const GUEST_SESSION_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;

const SERVER_ISSUED_PATTERN = new RegExp(`^[A-Za-z0-9_-]{${GUEST_ID_LENGTH}}$`);

export function generateAnonId(): string {
  return randomBytes(GUEST_ID_BYTES).toString('base64url');
}

/**
 * A stable, non-reversible short name for an anonId, for logs.
 *
 * The id itself is a bearer credential — holding it *is* owning the orders
 * (guest-claim.service.ts) — so it must never be written to a log, a trace or
 * an error report, all of which are read by more people and kept for longer
 * than the cookie ever is. A hash prefix is enough to answer the only questions
 * a log is asked here: is this the same session as the previous line, and did
 * it change across a request it should not have.
 */
export function anonIdFingerprint(value: unknown): string {
  if (typeof value !== 'string' || value === '') return 'none';
  return createHash('sha256').update(value).digest('hex').slice(0, 8);
}

/**
 * Whether a presented value has the shape this server issues.
 *
 * A cookie is attacker-settable, so this cannot prove the value came from us —
 * that is not what it is for. What it does is force an attacker who wants to
 * land on somebody's session to produce a specific 256-bit string, instead of
 * walking a short or sequential id space. Values that fail are treated as absent
 * and replaced, which is also what retires the old client-generated ids.
 */
export function isServerIssuedAnonId(value: unknown): value is string {
  return typeof value === 'string' && SERVER_ISSUED_PATTERN.test(value);
}

/**
 * Mirrors AuthService.getCookieOptions: httpOnly always, `secure` + `sameSite`
 * hardened in production. `domain` is driven by `COOKIE_DOMAIN` rather than
 * hardcoded — see #27, which is the same bug on the auth cookies.
 */
export function guestSessionCookieOptions(): CookieOptions {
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
    maxAge: GUEST_SESSION_MAX_AGE_MS,
    ...(isDeployed && domain ? { domain } : {}),
  };
}

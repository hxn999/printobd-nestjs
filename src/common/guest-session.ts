import { randomBytes } from 'crypto';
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

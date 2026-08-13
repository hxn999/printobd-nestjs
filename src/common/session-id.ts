import { randomBytes } from 'crypto';

/**
 * The CSRF session identifier — a stable name for "this login session".
 *
 * IT IS NOT A CREDENTIAL. Nothing authenticates with it: no guard reads it, it
 * grants no access, and knowing it lets you do nothing. It exists for exactly
 * one consumer, `getSessionIdentifier` in csrf.ts, which HMACs it into every
 * CSRF token and re-derives it on every validation.
 *
 * It exists because the thing that used to play that role — the `accessToken`
 * cookie — is the wrong shape for the job in two ways, and both of them logged
 * people out:
 *
 *   1. It expires. The cookie carries a real browser expiry matching the JWT's
 *      lifetime (15 minutes by default), so the browser deletes it and the
 *      identifier changes to `''` on its own, with no action from the user. The
 *      very next request is `POST /auth/refresh` — the one request whose entire
 *      purpose is to run *without* a valid access token — and the CSRF
 *      middleware rejected it with a 403 before the controller ever ran. The
 *      refresh token in the database was still perfectly valid and was never
 *      even read, which is why nothing in the auth logs showed a failure. The
 *      session simply died after 15 minutes and the user had to sign in again.
 *
 *   2. It rotates. A successful refresh mints a new access token, so even once
 *      the refresh itself was let through, the identifier changed again and the
 *      first mutating request after every refresh 403'd too.
 *
 * The identifier has to outlive both events, so it is its own cookie: minted at
 * sign-in, left untouched by refresh, cleared at logout. A fresh value at every
 * sign-in is deliberate — it retires the pre-login identifier, which is what
 * stops a token minted under an attacker-fixed identity from surviving into the
 * victim's authenticated session.
 *
 * Cookie options come from AuthService.getCookieOptions, so httpOnly / secure /
 * sameSite / domain stay in step with the other session cookies (#27).
 */
export const SESSION_ID_COOKIE = 'sid';

/** 32 bytes → 256 bits → 43 base64url characters. Same as the guest id (#7). */
const SESSION_ID_BYTES = 32;

/**
 * Matches the refresh token's own 30-day lifetime
 * (RefreshTokenService.createToken's `expiresInDays` default). The identifier
 * must never expire *before* the session it names, or bug #1 above comes back
 * wearing a longer timer.
 */
export const SESSION_ID_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export function generateSessionId(): string {
  return randomBytes(SESSION_ID_BYTES).toString('base64url');
}

# `POST /api/auth/google`

Signs a user in (or silently registers one) from a Google ID token obtained
client-side via Google Identity Services / Google Sign-In. Issues the same
`accessToken` / `refresh_token` session cookies as `POST /api/auth/login` —
from the caller's point of view this is just another way to reach an
authenticated session, not a separate auth system.

Implemented in `src/auth/auth.controller.ts#googleLogin` →
`src/auth/auth.service.ts#googleLogin`. User lookup/link/create lives in
`src/user/user.service.ts#findOrCreateByGoogle`.

---

## Prerequisites (every state-changing request)

1. **CSRF token.** `GET /api/csrf-token` once, then send the returned token
   back as the `x-csrf-token` header on this request. See
   [`../../error-catalog.md`](../error-catalog.md#1-cross-cutting-can-happen-on-almost-any-route).
2. **Credentials.** Send with `credentials: 'include'` (fetch) or
   `withCredentials: true` (axios) — the CSRF cookie and, on success, the
   session cookies round-trip through this.
3. **Origin.** Caller's origin must be in `CORS_ORIGINS` (server config).

## Feature flag

Google sign-in requires `GOOGLE_CLIENT_ID` to be set in the backend's
environment (optional key, see `src/config/env.validation.ts`). If unset, this
endpoint always returns **503** — see the error table below. There is no way
to detect this ahead of time from the frontend other than attempting the call
or having it configured out-of-band.

---

## Request

```
POST /api/auth/google
Content-Type: application/json
x-csrf-token: <token from GET /api/csrf-token>
```

```json
{
  "idToken": "eyJhbGciOiJSUzI1NiIsImtpZCI6..."
}
```

| Field | Type | Required | Notes |
|---|---|---|---|
| `idToken` | `string` | yes | The raw Google ID token (JWT) from the client-side Google Sign-In flow — **not** an access token, and not anything decoded/re-signed by the frontend. Verified server-side against Google's public keys and the configured `GOOGLE_CLIENT_ID` audience via `google-auth-library`. |

Body is validated by `GoogleLoginDto`
(`src/auth/dto/googleLoginDto.ts`) under the global `ValidationPipe`
(`whitelist: true, forbidNonWhitelisted: true`) — any extra field in the body
is a 400, not silently ignored.

## Success response — `200 OK`

Sets two cookies (`httpOnly`; see [`cookies.md`](./cookies.md) for exact
attributes) and returns:

```json
{
  "user": {
    "name": "Jane Doe",
    "email": "jane@example.com"
  },
  "isNewUser": false
}
```

| Field | Type | Notes |
|---|---|---|
| `user.name` | `string` | `fullName` on the User row — from the Google profile (`payload.name`) only the first time the account is created; a returning user's stored name wins even if their Google profile name changed since. |
| `user.email` | `string` | The account's email — for a newly linked account, this is whatever the account already had, not necessarily identical casing to the Google profile email (case-insensitive match, see [Account linking](#account-linking-behavior) below). |
| `isNewUser` | `boolean` | `true` only when this call created the User row. `false` for both "already had this Google account linked" and "linked Google onto an existing password account". Frontend can use this to show a first-time-signup nudge (e.g. "set a password" prompt), but should not treat `false` as "definitely has a password" — see below. |

No response body field ever carries the password that was generated for a
Google-only account — it is generated, hashed, and stored server-side only;
there is no flow to retrieve or display it.

## Error responses

| Status | `message` | Fires when | Frontend handling |
|---|---|---|---|
| 400 | `"idToken must be a string."` / `"Google ID token is required."` | `idToken` missing, empty, or not a string. | Client bug — don't send the request until Google Sign-In actually returned a token. |
| 400 | `"property X should not exist"` | Body has a field other than `idToken`. | Send only `{ idToken }`. |
| 401 | `"Invalid Google token"` | Token verification failed: bad signature, expired, wrong audience (issued for a different `GOOGLE_CLIENT_ID` than this backend is configured with), or malformed. The real library error is logged server-side only, never returned (matches the #28 no-internal-leak rule in the error catalog). | Re-run the Google Sign-In flow to get a fresh token; if this repeats for every attempt, the frontend's Google OAuth client ID is likely misconfigured against the backend's. |
| 401 | `"Google account has no verified email"` | Token verified, but the account has no email, or Google reports `email_verified: false`. | Tell the user to verify their email with Google first, or offer email/password signup instead — there's no retry that fixes this without the user acting on the Google side. |
| 401 | `"Account is deactivated"` | Token verified and matched to an existing (or newly-linked) account that has `isActive: false`. Identical wording/handling to the same error on `/auth/login` — see the error catalog. | Sign the user out client-side, show a "contact support" message. |
| 403 | `"invalid csrf token"` | Missing/stale/mismatched `x-csrf-token`. | Fetch `/api/csrf-token` first; see Prerequisites above. |
| 429 | `"ThrottlerException: Too Many Requests"` | More than 10 requests/minute from the same IP (`@Throttle({ default: { limit: 10, ttl: 60_000 } })` on this route — see `src/auth/auth.controller.ts`). | Back off; don't auto-retry a failed Google login in a tight loop. |
| 503 | `"Google sign-in is not configured"` | `GOOGLE_CLIENT_ID` is unset on the backend. | Hide/disable the "Sign in with Google" button, or surface a "temporarily unavailable" state — this is an environment/deploy issue, not something the end user can fix. |

All errors above follow the standard envelope
(`{ statusCode, message, requestId }`) — see
[`../../error-catalog.md`](../error-catalog.md).

---

## Account linking behavior

`findOrCreateByGoogle` resolves the account in this order, and it is
important the frontend not assume "email/password never coexists with
Google":

1. **`googleId` already linked** → sign in as that user. (`isNewUser: false`)
2. **No `googleId` match, but an existing account has the same email** → the
   Google account is linked onto that existing row (`googleId` set on it).
   The user now has **both** a password and Google sign-in on the same
   account. (`isNewUser: false`)
3. **No match at all** → a new account is created with a random,
   never-disclosed password and the Google profile's `name`/`picture`.
   (`isNewUser: true`)

Consequence for the frontend: after a `isNewUser: false` Google login, do
**not** assume the account has no usable password — it may have signed up
originally with email/password and only just linked Google, or vice versa.
`GET /api/auth/me` is the source of truth for what the account looks like
post-login, not the shape of how the user just authenticated.

There is currently no unlink/disconnect-Google endpoint and no endpoint that
reports whether a given account has a Google identity linked.

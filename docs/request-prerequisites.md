# Request Prerequisites

How to configure and call this API from a browser client without hitting CORS,
CSRF, or auth-related errors (403/401). This documents the actual runtime
behavior wired up in `src/main.ts`, `src/common/csrf.ts`, `src/auth/*`.

## 1. Base URL and prefix

All routes are mounted under `API_PREFIX` (see `src/common/api-prefix.ts`),
**except** `/health`. Example: `POST /auth/login` is actually
`POST /<API_PREFIX>/auth/login`. Use `withApiPrefix()` client-side or hardcode
the same prefix — never hit a bare path and assume it matches.

## 2. CORS — `credentials: true` + explicit origin allowlist

`app.enableCors` (`src/main.ts:51-68`) allows only origins listed in the
`CORS_ORIGINS` env var (comma-separated), checked in **every** environment
(dev included) — there is no NODE_ENV bypass. Requirements for a browser client:

- The page's origin must be in `CORS_ORIGINS` on the server, exactly
  (scheme + host + port).
- Every `fetch`/`axios` call must set `credentials: 'include'` (fetch) or
  `withCredentials: true` (axios) — cookies are how auth state travels, and
  the server sets `Access-Control-Allow-Credentials: true` only for allowed
  origins.
- Requests with no `Origin` header (curl, server-to-server, mobile apps) skip
  the check entirely — this only affects browser JS.
- A disallowed origin fails **silently** (no CORS header, browser blocks the
  read) — it does not throw a 500 or 403 from the server; check the browser
  console/network tab for a CORS error, not the response body.

## 3. Cookies — `httpOnly`, `sameSite=lax`, `secure` in production

`accessToken` and `refresh_token` are set as `httpOnly` cookies
(`auth.service.ts:61-84`), so:

- They are never readable/settable from client JS — no `document.cookie`
  tricks, the browser must send them automatically.
- In production (`NODE_ENV=production`): `secure: true` — the client **must**
  use HTTPS, or the cookie is never sent/stored, and every authenticated
  request will 401.
- `COOKIE_DOMAIN` must be set correctly in production if the frontend and API
  are on different subdomains, or the cookie won't be visible to the API host.
- `sameSite: 'lax'` — top-level navigation GETs still carry the cookie, but
  cross-site POSTs from a different site (e.g. an attacker's form) do not.
  This is not sufficient alone against CSRF (see §4).

## 4. CSRF token — required on every state-changing request

`doubleCsrfProtection` (`src/common/csrf.ts`) runs globally on all non-exempt
routes. To make **any** mutating request (`POST`/`PUT`/`PATCH`/`DELETE`)
succeed:

1. `GET /csrf-token` first, with credentials included. This returns the token
   in the JSON body and sets a matching `csrfToken` httpOnly cookie.
2. Echo that token back on the mutating request via the `x-csrf-token` header.
3. Re-fetch a new token after login/logout — and at no other scheduled time.
   The token is bound to the caller's session identity (`sid` once signed in,
   `anonId` for a guest); once that identity changes, the old token stops
   validating and the request will get a CSRF 403. This is why
   `GET /csrf-token` is self-healing — call it again rather than reusing a
   stale token.

   It is deliberately **not** bound to `accessToken`. It was once, and since
   that cookie expires on its own after 15 minutes and is replaced on every
   refresh, every session died on a timer with `POST /auth/refresh` itself
   answering 403. `sid` survives both events.

**Exempt paths** (no CSRF token needed, verified another way): the aamarPay
payment callback routes — `/payments/success`, `/payments/fail`,
`/payments/cancel`, `/payments/ipn` — plus `POST /auth/refresh` (authenticated
by the single-use httpOnly refresh token, and the path a client must be able to
take when it has nothing else left), `POST /devices/releases` and
`/installer.sh`. Matched by exact `req.path`, prefix included. Everything else
needs the header.

## 5. Auth guard — Bearer-less, cookie-based

`AuthGuard` (`src/auth/auth.guard.ts`) reads the JWT from the `accessToken`
cookie only — **not** an `Authorization` header. Sending a bearer token does
nothing; you must have gone through `/auth/login` (or `/auth/refresh`) so the
cookie is set, and the browser must be permitted to send it (see §2, §3).

- Missing/expired `accessToken` → 401 `Invalid or expired token`. Call
  `POST /auth/refresh` (uses the `refresh_token` cookie) to get a new one,
  then retry.
- Routes marked `@Public()` skip the guard entirely.

## 6. Rate limits (`@Throttle`)

Exceeding these returns `429`, not `403` — don't mistake one for the other
when debugging:

| Route | Limit |
|---|---|
| `POST /auth/login` | 5 / 60s |
| `POST /auth/refresh` | 20 / 60s |
| `POST /auth/forgot-password` | 5 / 60s |
| `POST /auth/reset-password` | 5 / 60s |

## 7. Body validation

Global `ValidationPipe` has `whitelist: true` + `forbidNonWhitelisted: true` —
any field not declared on the target DTO causes a `400`, not silently dropped.
Send exactly the DTO shape (`SigninDto`, `PasswordChangeDto`, etc.).

## Checklist before calling a mutating endpoint from a browser

- [ ] Frontend origin is in server `CORS_ORIGINS`
- [ ] Request uses `credentials: include` / `withCredentials: true`
- [ ] Using HTTPS in any environment where `NODE_ENV=production`
- [ ] Fetched a fresh `GET /csrf-token` since the last login/logout
- [ ] `x-csrf-token` header set on the request
- [ ] Path includes the API prefix
- [ ] Body matches the DTO exactly (no extra fields)
- [ ] Under the route's throttle limit

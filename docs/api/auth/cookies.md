# Session cookies

Shared by every login path — `POST /auth/login`, `POST /auth/google`,
`POST /auth/refresh` — so it's documented once here instead of repeated per
endpoint. Set in `src/auth/auth.service.ts`
(`getCookieOptions`/`refreshToken.service.ts`).

| Cookie | Contents | TTL | Notes |
|---|---|---|---|
| `accessToken` | Signed JWT, `{ id, roles }` (`UserPayload`, `src/auth/auth.service.ts`) — role NAMEs only, not permission codes. Verified by `AuthGuard` on protected routes, which then resolves the current permission set per-request via `PermissionsCacheService` (`src/rbac/permissions-cache.service.ts`), a 60s-TTL Redis cache in front of `UserService.getUserPermissions`. | `JWT_EXPIRATION_TIME` (15 minutes by default). The cookie's browser expiry is read off the JWT's own `exp` claim, so the two cannot drift — they were separate numbers once, and raising the env var did nothing. | Not readable by JS (`httpOnly`). Re-minted by `POST /auth/refresh`. Clients must not hardcode the lifetime — see [clients.md](./clients.md) §3. |
| `refresh_token` | `"<refreshTokenRowId>.<rawSecret>"`. The raw secret is bcrypt-hashed before storage — the DB never holds a usable token. | 30 days from issuance, rotated (extended) on every successful `POST /auth/refresh`. | Single-use rotation: reuse of an already-rotated token is treated as theft and revokes the whole session family (`refreshToken.service.ts`; see `"Possible token reuse detected"` in the error catalog). |
| `sid` | 32 bytes of CSPRNG entropy, base64url (43 chars). The CSRF session identifier and nothing else (`src/common/session-id.ts`) — it authenticates nothing, no guard reads it, and holding it grants no access. | 30 days, matching the refresh token. | Minted fresh at every sign-in, **left untouched by `POST /auth/refresh`**, cleared at logout. That stability is the point: the CSRF token is HMAC'd against this value, and binding it to `accessToken` instead meant every session died 15 minutes after login with refresh itself answering 403. |

## Attributes

All three cookies: `httpOnly: true`, `path: '/'`.

| | Development (`NODE_ENV != production`) | Production |
|---|---|---|
| `secure` | `false` | `true` |
| `sameSite` | `lax` | `lax` |
| `domain` | unset (host-only) | `COOKIE_DOMAIN` env var if set (e.g. `.printobd.com`), otherwise host-only |

`sameSite: 'lax'` in both environments — unlike some other cookie-based
setups in this org, this backend does **not** use `sameSite: 'none'` for
cross-site embedding. A frontend on a different registrable domain than
`COOKIE_DOMAIN` will not receive these cookies on cross-site requests; it
must be served from a subdomain the cookie's `domain` covers, or from the
exact host in dev.

## CSRF

Every non-`GET` request needs an `x-csrf-token` header matching the `csrfToken`
cookie, from `GET /api/csrf-token`. The token is bound to `sid` (or `anonId` for
a guest), so it survives an access-token expiry and a refresh, and is
invalidated only by sign-in and logout. `POST /auth/refresh` is exempt so a
client that has lost its token can still recover its session.

The full client-side contract — when to re-fetch, when to refresh, why the
refresh call must be single-flighted — is [clients.md](./clients.md).

## Permission propagation delay

Permissions are no longer baked into the token — only role names are.
`AuthGuard`/`PublicAuthGuard` resolve `roles → permissions` on every request
through `PermissionsCacheService`, which caches the result per-user for 60
seconds behind a single global version key. Any write that changes what a
role or permission means (`RoleService.update`/`remove`,
`PermissionService.update`/`remove`, or a user's role reassignment via
`UserService.create`/`update`) bumps that version key, which invalidates
every cached entry at once.

Consequences for a client:
- An admin revoking a role/permission takes effect for the affected user
  within **at most ~60 seconds** — a large improvement over the previous
  design, where a permission baked into the JWT only changed on the next
  `POST /auth/refresh` (up to the full 15-minute access-token lifetime).
- There is no hard transactional guarantee tying "the DB write happened" to
  "the cache is now invalidated" — a request that lands in the narrow window
  between the two can still read a just-cached, now-stale value. This is
  expected and bounded by the TTL, not a bug to work around client-side.
- If Redis is unreachable, `PermissionsCacheService` fails open: every
  request falls back to a live DB read (`UserService.getUserPermissions`).
  No propagation delay in that mode, but no caching benefit either — this is
  intentional (never trade a wrong/stale permission for one Redis hiccup).

## Implications for `POST /auth/google` specifically

- The Google ID token itself is never persisted or reflected back in any
  cookie — it's a one-time bearer credential, verified once, then discarded.
  Everything the client holds afterward is the same `accessToken` /
  `refresh_token` pair any other login path issues.
- A client that already has a valid session and calls `POST /auth/google`
  again (e.g. re-authenticating in the same tab) gets a **new** rotated
  `refresh_token` — the previous one is not implicitly revoked by this call.
  Only `logout`, `change-password`, and `reset-password` explicitly revoke
  outstanding sessions.

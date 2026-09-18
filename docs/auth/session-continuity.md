# Session continuity — why the dashboard used to log you out

Module doc for the auth module's refresh path. Read
[`README.md`](./README.md) for the session as a whole,
[`../api/auth/clients.md`](../api/auth/clients.md) for the client-side
contract, and this file for what the *server* now guarantees when an access
token expires.

Two earlier fixes live in this area already — the CSRF identifier moving off
`accessToken` onto `sid` (`src/common/session-id.ts`), and the access-token
cookie's browser expiry being read off the JWT's own `exp`. Both were real,
and neither was the whole story: sessions still ended on their own, roughly
one `JWT_EXPIRATION_TIME` after sign-in.

## The symptom

Sign in, work normally, and after about an hour (`JWT_EXPIRATION_TIME` on the
prod stack) the dashboard demands a full login again — despite a
`refresh_token` row with 30 days left on it. Logs showed nothing but an
occasional `Access token refresh failed: ...` at warn level.

## What was actually happening

The access token expires, the browser drops its cookie, and every open panel
401s at the same instant. From there, four separate things could end the
session, all of which surfaced to the client as the same `401` — which
`clients.md` §3 defines as *"the session is genuinely over: log in again"*.

### 1. The old credential was destroyed before the new one was delivered

`AuthService.refreshAccessToken` used to run in this order:

1. `validateAndRotate(token)` — **`deleteMany` on the presented row**
2. `userService.findOne(userId)` — a query
3. `userService.getUserRoles(userId)` — a query
4. `jwtService.signAsync(...)`
5. `res.cookie('refresh_token', ...)` / `res.cookie('accessToken', ...)`

Three fallible awaits stood between destroying the old credential and handing
back the new one, and the method's `catch` answers all of them with a 401 and
**no `Set-Cookie` at all**. So a single dropped Postgres connection — routine
on a pooled, scale-to-zero Neon endpoint, and most likely on precisely this
call, since a refresh at the expiry boundary is often the first query after an
idle stretch — did not fail the refresh. It *ended the session*: the browser
kept a cookie whose row no longer existed, and every later attempt found
nothing to validate.

**Now:** the token is checked (`RefreshTokenService.validate`), all the
fallible work happens while it is still valid, and it is retired only once the
replacement exists (`RefreshTokenService.rotate`). A failure anywhere in
between costs the caller one 401 and nothing else — the same cookie works on
the retry. `auth.service.spec.ts` pins the call order.

### 2. Rotation had no tolerance for concurrency

`refresh_token` is single-use by design. The old implementation enforced that
by deleting the row, so of six panels refreshing on the same cookie, one won
and five were told `Token invalid`.

**Now:** rotation marks the row revoked and sets its `expiresAt` to
`now + ROTATION_GRACE_MS` (60s) instead of deleting it. Inside that window the
presented token still authenticates and simply yields another replacement, so
every concurrent refresh comes away with a working session. Outside it the row
is expired and every reuse check applies unchanged.

Clients should still single-flight their refreshes (`clients.md` §3) — it is
cheaper and it is still the contract. The server just no longer punishes a
client that doesn't with a forced re-login.

> **The invariant this creates:** nothing may set `revoked: true` without also
> bringing `expiresAt` forward. `validate` accepts a revoked row while it is
> inside its grace window, so a revocation that set only the flag would leave
> the token working for the rest of its 30 days. `revocation()` in
> `RefreshTokenService` is the one place that spells this out; the only other
> writer is `UserService.updateStatus` (deactivation), which does the same.
> Rows are no longer deleted on rotation either, so `createToken` purges the
> user's dead rows as it issues a new one.

### 3. A failed permission lookup wore a 401

`AuthGuard` wrapped both `verifyAsync` **and**
`PermissionsCacheService.getPermissions` in one `try`, and answered everything
with `401 Invalid or expired token`. A Redis outage or a Postgres error in the
fallback loader was therefore indistinguishable from an expired token: the
client refreshed (successfully), retried, got the same 401 and gave up.
`PublicAuthGuard` had the mirror-image version — it swallowed the same failure
and continued as *anonymous*, so a signed-in user's own orders quietly vanished
from a 200 response.

**Now:** only `verifyAsync` sits inside the `try` in both guards. A broken
dependency is a 5xx, which is visible and is not a logout.

### 4. One throttle bucket for everybody

`ThrottlerGuard` keys on `req.ip`, and `trust proxy` was never set, so behind
Traefik every request appeared to come from the same docker-network address.
`POST /auth/refresh` is throttled to 20/min, so a handful of dashboards and
print clients crossing the expiry boundary together exhausted a *shared*
allowance and got 429s that look exactly like a dead session.

**Now:** `app.set('trust proxy', 1)` in `main.ts` — one hop, matching the one
proxy in `docker/docker-compose.app.yml`. A fixed hop count means Express reads
the client address from the right-hand end of `X-Forwarded-For`, which a caller
cannot forge.

## Security notes

- **The grace window is a real, deliberate trade.** A stolen refresh token
  replayed within 60 seconds of a legitimate rotation is accepted. That is the
  standard cost of rotation grace, and it buys back the thing the strict
  version was costing: sessions that survive their own expiry boundary. Reuse
  outside the window is still rejected, and a wrong *secret* against a live row
  still burns every token the user has.
- **A lost race is not theft.** The reuse wipe fires on a hash mismatch only —
  never on `count === 0` from the rotation update, which is just a concurrent
  refresh.
- **Nothing about revocation got weaker.** Logout, password change, password
  reset and deactivation all expire the rows they revoke, so they take effect
  immediately, exactly as before.

## Where this lives

| Concern | File |
|---|---|
| Rotation, grace window, revocation invariant, purge | `src/auth/refreshToken.service.ts` |
| Refresh ordering, error logging | `src/auth/auth.service.ts` (`refreshAccessToken`) |
| Guard `try` narrowing | `src/auth/auth.guard.ts`, `src/auth/public-auth.guard.ts` |
| Deactivation revoking with an expiry | `src/user/user.service.ts` (`updateStatus`) |
| Proxy hop count | `src/main.ts` |

No schema change: the fix reuses the existing `revoked` and `expiresAt`
columns. A `replacedByTokenId` chain would let the grace window hand back the
*same* successor rather than minting a second live token, and is the natural
follow-up on `main` — it needs a migration, which is why it is not in this
hotfix.

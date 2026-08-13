# Auth API — Google Sign-In & RBAC

Contract for the Google OAuth login endpoint added to `src/auth/*`, ported
from `misk-bd-backend`'s implementation, plus the roles-in-JWT +
cached-permissions RBAC architecture (also ported from `misk-bd-backend`)
that both this endpoint and every other login path now share.

- [`google-login.md`](./google-login.md) — `POST /api/auth/google` request/response/error contract, feature-flag behavior, account-linking rules.
- [`cookies.md`](./cookies.md) — the `accessToken`/`refresh_token`/`sid` session cookies every login path sets, including the JWT's `{ id, roles }` shape and how permissions are resolved per-request from a Redis-backed cache.
- [`clients.md`](./clients.md) — how to **implement** auth in a client (browser dashboard and the print client): the CSRF token's lifecycle, when to refresh, and the single-flight rule. Start here if a session is dying on a timer.

For the rest of `/api/auth/*` (`login`, `logout`, `refresh`, `me`,
`change-password`, `forgot-password`, `reset-password`) and the full
cross-cutting error list (CSRF, throttling, validation), see
[`../../error-catalog.md`](../error-catalog.md).

## What changed to support this

| File | Change |
|---|---|
| `prisma/schema.prisma` | `User.googleId String? @unique`, `User.avatarUrl String?` (migration `prisma/migrations/20260804000000_google_signin`). |
| `src/user/user.service.ts` | `findByGoogleId`, `findOrCreateByGoogle`. |
| `src/auth/dto/googleLoginDto.ts` | New — `{ idToken: string }`. |
| `src/auth/auth.service.ts` | `googleLogin(idToken, res)` — verifies the ID token via `google-auth-library`, resolves/creates the user, issues the standard session cookies. |
| `src/auth/auth.controller.ts` | `POST /auth/google`, throttled 10/min/IP. |
| `src/config/env.validation.ts` | `GOOGLE_CLIENT_ID` added to `OPTIONAL_OTHER` — feature is opt-in, absence doesn't fail boot. |
| `.env.dev.example`, `.env.prod.example` | `GOOGLE_CLIENT_ID=` key documented. |

### RBAC refactor: roles-in-JWT + cached permissions

| File | Change |
|---|---|
| `src/rbac/permissions-cache.service.ts`, `.module.ts` | New — Redis-backed `PermissionsCacheService`, 60s TTL, global-version-key invalidation. `@Global()` module registered once in `AppModule`. |
| `src/user/user.service.ts` | New `getUserRoles(userId)`; `invalidateAll()` called from `create`/`update` when `roleIds` change. |
| `src/rbac/role/role.service.ts`, `src/rbac/permission/permission.service.ts` | `invalidateAll()` called from `update`/`remove` (not `create` — see inline comments for why). |
| `src/auth/auth.service.ts` | `UserPayload` now `{ id, roles }`; new `AuthenticatedUser = UserPayload & { permissions }` for the resolved, request-scoped shape. `login`/`refreshAccessToken`/`googleLogin` sign roles, not permissions. `getCurrentUser` returns both. |
| `src/auth/auth.guard.ts`, `src/auth/public-auth.guard.ts` | Resolve `permissions` via `PermissionsCacheService.getPermissions(id)` after verifying the token, before attaching `request.user`. |
| `src/auth/require-permission.guard.ts`, `src/auth/auth.controller.ts` | Type-only: `UserPayload` → `AuthenticatedUser`. Permission-membership logic (including the `_R`/`_W`→`_RW` fallback) unchanged. |
| `package.json` | `ioredis` added as an explicit dependency (was previously only transitive via `bullmq`). |

## Deploy note

The Prisma migration (`20260804000000_google_signin`) has **not** been
applied to any database by this change — it was written by hand and needs
`prisma migrate deploy` run against dev/prod once reviewed, the same way
every other migration in this repo is rolled out (see
`docs/parameter-store.md` / the deploy docs for the actual procedure). Until
then, `GOOGLE_CLIENT_ID` should also stay unset in deployed environments —
the code guards against it being unset (503), but Prisma will error on
`googleId`/`avatarUrl` if the migration hasn't run and something reaches
`findOrCreateByGoogle`.

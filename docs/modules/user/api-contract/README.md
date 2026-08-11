# User Module — API Contract

Base path: `/api/user` (`API_PREFIX` = `api`, see `src/common/api-prefix.ts`).

Source: `src/user/user.controller.ts`, `src/user/user.service.ts`.

## Auth & guards

Every route on this controller runs behind, in order:

1. `AuthGuard` — requires a valid `accessToken` httpOnly JWT cookie. No cookie / invalid / expired → `401 Unauthorized`.
2. `RequirePermissionGuard` — requires the RBAC permission(s) named on the route (`@RequirePermissions(...)`). Missing → `403 Forbidden`.

There is no `@Public()` route in this module — it is entirely admin-facing. Permission codes follow the module's `X_READ` / `X_WRITE` convention; a caller holding `USER_READ_WRITE` satisfies both `USER_READ` and `USER_WRITE` (see `RequirePermissionGuard`'s suffix-merge rule).

Global request pipeline that applies to every endpoint below:

- `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })` — unknown body fields → `400 Bad Request`; validator failures → `400 Bad Request` with a `message` array.
- CSRF (`doubleCsrfProtection`) — every non-GET request must carry a valid CSRF token (via header, sourced from `GET /csrf-token`), or `403 Forbidden`.
- All errors are normalized by `AllExceptionsFilter` to `{ statusCode, message, requestId }`.

## Data shape notes

- **`password` is never returned.** `PrismaService` applies a global Prisma `omit: { user: { password: true } }`; no endpoint in this controller opts back in, so every response below omits the field entirely (not `null` — the key is absent).
- `User.id` is numeric (`Int`, autoincrement), not a UUID.
- `roleIds` in request bodies refers to `Role.name` (`Role`'s primary key is `name`, not a numeric id) — despite the field name, values are role name strings (e.g. `"ADMIN"`), not integers.

---

## `POST /api/user`

Create a user, optionally assigning roles.

**Permission:** `USER_WRITE`

### Request body — `CreateUserDto`

| Field | Type | Required | Constraints |
|---|---|---|---|
| `email` | `string` | yes | must be a valid email; unique |
| `fullName` | `string` | yes | non-empty |
| `password` | `string` | yes | 8–72 chars; must contain uppercase, lowercase, digit, and special character |
| `isActive` | `boolean` | no | defaults to `true` at the DB level if omitted |
| `roleIds` | `string[]` | no | list of `Role.name` values to assign |

```json
{
  "email": "user@example.com",
  "fullName": "John Doe",
  "password": "Passw0rd!",
  "isActive": true,
  "roleIds": ["ADMIN"]
}
```

### Response — `201 Created`

The created user, with `roles` as raw `UserRole` join rows (not the joined `Role` objects — see note below).

```json
{
  "id": 1,
  "email": "user@example.com",
  "fullName": "John Doe",
  "isActive": true,
  "createdAt": "2026-08-10T12:00:00.000Z",
  "updatedAt": "2026-08-10T12:00:00.000Z",
  "failedLoginAttempts": 0,
  "lockedUntil": null,
  "googleId": null,
  "avatarUrl": null,
  "roles": [
    { "userId": 1, "roleId": "ADMIN" }
  ]
}
```

> **Note:** `create`'s Prisma query does `include: { roles: true }`, which returns bare `UserRole` rows (`{ userId, roleId }`), unlike `findOne`/`GET /api/user/:id`, which additionally joins through to full `Role` objects. Callers that need full role details after creation should follow up with `GET /api/user/:id`.

### Errors

| Status | Cause |
|---|---|
| `400` | Validation failure (bad email, weak password, unknown field, etc.) |
| `401` | Missing/invalid access token |
| `403` | Missing `USER_WRITE`, or CSRF check failed |
| `409` | `email` already exists |

---

## `GET /api/user`

List users, paginated and filterable.

**Permission:** `USER_READ`

### Query — `UserQueryDto`

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `page` | `number` | no | `1` | min `1` |
| `limit` | `number` | no | `10` | min `1` |
| `email` | `string` | no | — | case-insensitive substring match |
| `fullName` | `string` | no | — | case-insensitive substring match |
| `isActive` | `boolean` | no | — | exact match |

### Response — `200 OK`

```json
{
  "data": [
    {
      "id": 1,
      "email": "user@example.com",
      "fullName": "John Doe",
      "isActive": true,
      "createdAt": "2026-08-10T12:00:00.000Z",
      "updatedAt": "2026-08-10T12:00:00.000Z",
      "failedLoginAttempts": 0,
      "lockedUntil": null,
      "googleId": null,
      "avatarUrl": null
    }
  ],
  "meta": { "total": 1, "page": 1, "limit": 10, "lastPage": 1 }
}
```

Note: list rows do **not** include `roles` — `findAll` runs a plain `user.findMany` with no `include`. Fetch `GET /api/user/:id` for a given user's roles.

### Errors

| Status | Cause |
|---|---|
| `400` | Invalid pagination params (non-integer, `< 1`) |
| `401` | Missing/invalid access token |
| `403` | Missing `USER_READ` |

---

## `GET /api/user/:id`

Fetch one user by numeric id, including full role objects.

**Permission:** `USER_READ`

### Path params

| Param | Type |
|---|---|
| `id` | integer (`ParseIntPipe` — non-numeric → `400`) |

### Response — `200 OK`

```json
{
  "id": 1,
  "email": "user@example.com",
  "fullName": "John Doe",
  "isActive": true,
  "createdAt": "2026-08-10T12:00:00.000Z",
  "updatedAt": "2026-08-10T12:00:00.000Z",
  "failedLoginAttempts": 0,
  "lockedUntil": null,
  "googleId": null,
  "avatarUrl": null,
  "roles": [
    {
      "name": "ADMIN",
      "code": "admin_code",
      "description": "Administrator role",
      "createdAt": "2026-08-10T12:00:00.000Z",
      "updatedAt": "2026-08-10T12:00:00.000Z"
    }
  ]
}
```

### Errors

| Status | Cause |
|---|---|
| `400` | `id` is not an integer |
| `401` | Missing/invalid access token |
| `403` | Missing `USER_READ` |
| `404` | No user with that id |

---

## `PATCH /api/user/:id`

Update a user's profile fields and/or role assignment. **Cannot** change `isActive` or `password` — those have dedicated endpoints below (deliberately, per `docs/hardening-plan.md #31`, so activation and password resets are their own audited action rather than one field on a general edit).

**Permission:** `USER_WRITE`

### Path params

| Param | Type |
|---|---|
| `id` | integer |

### Request body — `UpdateUserDto`

`PartialType(OmitType(CreateUserDto, ['isActive', 'password']))` — every field optional, and `isActive`/`password` are rejected outright by `forbidNonWhitelisted` if sent.

| Field | Type | Required |
|---|---|---|
| `email` | `string` | no |
| `fullName` | `string` | no |
| `roleIds` | `string[]` | no — if present (even `[]`), fully **replaces** the user's role set |

```json
{ "fullName": "Jane Doe", "roleIds": ["ADMIN", "SUPPORT"] }
```

### Response — `200 OK`

Same shape as `POST /api/user`'s response (roles as raw `UserRole` rows, per the `include: { roles: true }` in `update`).

### Behavior notes

- Sending `roleIds` (including an empty array) deletes all existing `UserRole` rows for the user and re-inserts the given list; omitting `roleIds` entirely leaves current role assignments untouched.
- A role change triggers `PermissionsCacheService.invalidateAll()` — every cached permission set in the process is invalidated, not just this user's.

### Errors

| Status | Cause |
|---|---|
| `400` | Validation failure, or `isActive`/`password` present in body (rejected by whitelist) |
| `401` | Missing/invalid access token |
| `403` | Missing `USER_WRITE` |
| `404` | No user with that id |
| `409` | `email` already taken by another user |

---

## `DELETE /api/user/:id`

Hard-delete a user. Cascades `UserRole`, `RefreshToken`, `PasswordResetToken` rows (per Prisma `onDelete: Cascade`); `PrintOrder`/`PaymentTransaction` are set to `userId: null` or cascaded per their own relations.

**Permission:** `USER_WRITE`

### Path params

| Param | Type |
|---|---|
| `id` | integer |

### Response — `200 OK`

The deleted user row (Prisma's default `delete` return), password omitted.

### Errors

| Status | Cause |
|---|---|
| `400` | `id` is not an integer |
| `401` | Missing/invalid access token |
| `403` | Missing `USER_WRITE` |
| `404` | No user with that id |

---

## `PATCH /api/user/:id/status`

Activate or deactivate a user. This is the **only** path that may flip `isActive`.

**Permission:** `USER_WRITE`

### Path params

| Param | Type |
|---|---|
| `id` | integer |

### Request body — `UpdateUserStatusDto`

| Field | Type | Required |
|---|---|---|
| `isActive` | `boolean` | yes |

```json
{ "isActive": false }
```

### Behavior notes

- Deactivating (`isActive: false`, from a currently-active user) additionally revokes every non-revoked `RefreshToken` row for that user in the same transaction — an already-issued session is killed, not just future logins blocked.
- Every call is logged at `warn` level: `User {id} isActive set to {isActive}`.

### Response — `200 OK`

The updated user row.

```json
{ "id": 1, "email": "user@example.com", "fullName": "John Doe", "isActive": false, "...": "..." }
```

### Errors

| Status | Cause |
|---|---|
| `400` | `isActive` missing or not a boolean |
| `401` | Missing/invalid access token |
| `403` | Missing `USER_WRITE` |
| `404` | No user with that id |

---

## `PATCH /api/user/:id/password`

Admin-initiated password reset. Sets the password directly — no knowledge of the old password is required (distinct from the self-service change-password flow in the auth module).

**Permission:** `USER_WRITE`

### Path params

| Param | Type |
|---|---|
| `id` | integer |

### Request body — `AdminResetPasswordDto`

| Field | Type | Required | Constraints |
|---|---|---|---|
| `newPassword` | `string` | yes | 8–72 chars; must contain uppercase, lowercase, digit, and special character |

```json
{ "newPassword": "NewPassw0rd!" }
```

### Behavior notes

- Every call is logged at `warn` level: `Password admin-reset for user {id}`.
- Does **not** revoke existing refresh tokens or force logout — only `PATCH /:id/status` does that.

### Response — `200 OK`

The updated user row (password omitted).

### Errors

| Status | Cause |
|---|---|
| `400` | `newPassword` missing or fails complexity rule |
| `401` | Missing/invalid access token |
| `403` | Missing `USER_WRITE` |
| `404` | No user with that id |

---

## Summary table

| Method | Path | Permission | Body | Success |
|---|---|---|---|---|
| POST | `/api/user` | `USER_WRITE` | `CreateUserDto` | `201` |
| GET | `/api/user` | `USER_READ` | — (query: `UserQueryDto`) | `200` |
| GET | `/api/user/:id` | `USER_READ` | — | `200` |
| PATCH | `/api/user/:id` | `USER_WRITE` | `UpdateUserDto` | `200` |
| DELETE | `/api/user/:id` | `USER_WRITE` | — | `200` |
| PATCH | `/api/user/:id/status` | `USER_WRITE` | `UpdateUserStatusDto` | `200` |
| PATCH | `/api/user/:id/password` | `USER_WRITE` | `AdminResetPasswordDto` | `200` |

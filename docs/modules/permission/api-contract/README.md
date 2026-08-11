# Permission Module — API Contract

Base path: `/api/permission` (`API_PREFIX` = `api`).

Source: `src/rbac/permission/permission.controller.ts`, `src/rbac/permission/permission.service.ts`.

## Auth & guards

Every route runs behind, in order:

1. `AuthGuard` — valid `accessToken` JWT cookie required. Missing/invalid → `401`.
2. `RequirePermissionGuard` — requires the named permission. Missing → `403`.

Global pipeline (shared with every module): `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })`, CSRF on non-GET requests, errors normalized to `{ statusCode, message, requestId }` by `AllExceptionsFilter`.

## Data shape notes

- `Permission.id` is numeric (autoincrement) and is what `permissionIds` on the Role module refers to.
- `code` is the literal string `RequirePermissionGuard` compares a caller's token permissions against (e.g. `USER_READ`, `USER_WRITE`, `USER_READ_WRITE`). Renaming a permission's `code` changes what string every route checking for it actually requires — see behavior notes on `PATCH`.
- `module` is a free-text grouping label (e.g. `"user"`, `"role"`), not a foreign key to anything.
- Every create/update/delete triggers `PermissionsCacheService.invalidateAll()` — a `code` rename or a permission's removal must not be served from a stale cache to any user's request mid-TTL.

---

## `POST /api/permission`

Create a new permission code.

**Permission:** `PERMISSION_WRITE`

### Request body — `CreatePermissionDto`

| Field | Type | Required | Constraints |
|---|---|---|---|
| `code` | `string` | yes | non-empty, unique |
| `module` | `string` | yes | non-empty |
| `description` | `string` | no | — |

```json
{
  "code": "CREATE_USER",
  "module": "user",
  "description": "Permission to create users"
}
```

### Response — `201 Created`

```json
{
  "id": 1,
  "code": "CREATE_USER",
  "module": "user",
  "description": "Permission to create users",
  "createdAt": "2026-08-10T12:00:00.000Z",
  "updatedAt": "2026-08-10T12:00:00.000Z"
}
```

### Errors

| Status | Cause |
|---|---|
| `400` | Validation failure (missing `code`/`module`, unknown field) |
| `401` | Missing/invalid access token |
| `403` | Missing `PERMISSION_WRITE`, or CSRF failed |
| `409` | `code` already exists |

---

## `GET /api/permission`

List permissions, paginated.

**Permission:** `PERMISSION_READ`

### Query — `PaginationQueryDto`

| Field | Type | Required | Default |
|---|---|---|---|
| `page` | `number` | no | `1` (min `1`) |
| `limit` | `number` | no | `10` (min `1`) |

Sorted by `code` ascending.

### Response — `200 OK`

```json
{
  "data": [
    {
      "id": 1,
      "code": "CREATE_USER",
      "module": "user",
      "description": "Permission to create users",
      "createdAt": "2026-08-10T12:00:00.000Z",
      "updatedAt": "2026-08-10T12:00:00.000Z"
    }
  ],
  "meta": { "total": 1, "page": 1, "limit": 10, "lastPage": 1 }
}
```

### Errors

| Status | Cause |
|---|---|
| `400` | Invalid pagination params |
| `401` | Missing/invalid access token |
| `403` | Missing `PERMISSION_READ` |

---

## `GET /api/permission/:id`

Fetch one permission by numeric id.

**Permission:** `PERMISSION_READ`

### Path params

| Param | Type |
|---|---|
| `id` | integer (`ParseIntPipe` — non-numeric → `400`) |

### Response — `200 OK`

```json
{
  "id": 1,
  "code": "CREATE_USER",
  "module": "user",
  "description": "Permission to create users",
  "createdAt": "2026-08-10T12:00:00.000Z",
  "updatedAt": "2026-08-10T12:00:00.000Z"
}
```

### Errors

| Status | Cause |
|---|---|
| `400` | `id` is not an integer |
| `401` | Missing/invalid access token |
| `403` | Missing `PERMISSION_READ` |
| `404` | No permission with that id |

---

## `PATCH /api/permission/:id`

Update a permission's fields.

**Permission:** `PERMISSION_WRITE`

### Path params

| Param | Type |
|---|---|
| `id` | integer |

### Request body — `UpdatePermissionDto`

`PartialType(CreatePermissionDto)` — every field optional.

| Field | Type | Required |
|---|---|---|
| `code` | `string` | no |
| `module` | `string` | no |
| `description` | `string` | no |

```json
{ "description": "Permission to create user accounts" }
```

### Behavior notes

- Changing `code` immediately changes the literal string that `RequirePermissionGuard` checks a caller's JWT-derived permission set against on every guarded route — any route decorated with the **old** code string via `@RequirePermissions(...)` in source becomes unreachable by holders of this permission until the source is updated to match, and any route already decorated with the **new** string becomes reachable. This is a source-level coupling, not something the API enforces or validates.
- The permission cache is invalidated immediately (`invalidateAll()`), so the effect above is live for the very next request, not delayed by the cache TTL.

### Response — `200 OK`

The updated permission row.

### Errors

| Status | Cause |
|---|---|
| `400` | Validation failure |
| `401` | Missing/invalid access token |
| `403` | Missing `PERMISSION_WRITE` |
| `404` | No permission with that id |
| `409` | New `code` collides with another existing permission |

---

## `DELETE /api/permission/:id`

Delete a permission. Cascades `RolePermission` rows for it — every role holding this permission loses it.

**Permission:** `PERMISSION_WRITE`

### Path params

| Param | Type |
|---|---|
| `id` | integer |

### Response — `200 OK`

The deleted permission row.

```json
{
  "id": 1,
  "code": "CREATE_USER",
  "module": "user",
  "description": "Permission to create users",
  "createdAt": "2026-08-10T12:00:00.000Z",
  "updatedAt": "2026-08-10T12:00:00.000Z"
}
```

### Errors

| Status | Cause |
|---|---|
| `400` | `id` is not an integer |
| `401` | Missing/invalid access token |
| `403` | Missing `PERMISSION_WRITE` |
| `404` | No permission with that id |

---

## Summary table

| Method | Path | Permission | Body | Success |
|---|---|---|---|---|
| POST | `/api/permission` | `PERMISSION_WRITE` | `CreatePermissionDto` | `201` |
| GET | `/api/permission` | `PERMISSION_READ` | — (query: `PaginationQueryDto`) | `200` |
| GET | `/api/permission/:id` | `PERMISSION_READ` | — | `200` |
| PATCH | `/api/permission/:id` | `PERMISSION_WRITE` | `UpdatePermissionDto` | `200` |
| DELETE | `/api/permission/:id` | `PERMISSION_WRITE` | — | `200` |

# Role Module — API Contract

Base path: `/api/role` (`API_PREFIX` = `api`).

Source: `src/rbac/role/role.controller.ts`, `src/rbac/role/role.service.ts`.

## Auth & guards

Every route runs behind, in order:

1. `AuthGuard` — valid `accessToken` JWT cookie required. Missing/invalid → `401`.
2. `RequirePermissionGuard` — requires the named permission. Missing → `403`.

Global pipeline (shared with every module): `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })`, CSRF on non-GET requests, errors normalized to `{ statusCode, message, requestId }` by `AllExceptionsFilter`.

## Data shape notes

- **`Role`'s primary key is `name` (a string), not a numeric id.** All path lookups (`GET/PATCH/DELETE /api/role/:name`) key on `name`, and `name` is what `roleIds` on the User module refers to.
- `code` is a separate, also-unique string field (e.g. `"admin_code"`) — distinct from `name`.
- `permissionIds` in request bodies are numeric `Permission.id` values (unlike role assignment on the User module, which uses names).
- Every response that includes `permissions` returns the joined `Permission` objects directly (already unwrapped from the `RolePermission` join table by the service layer) — never raw join rows.
- Any create/update/delete that changes a role's permission set or membership triggers `PermissionsCacheService.invalidateAll()`, invalidating every cached permission set process-wide, not just for affected users.

---

## `POST /api/role`

Create a role, optionally attaching permissions.

**Permission:** `ROLE_WRITE`

### Request body — `CreateRoleDto`

| Field | Type | Required | Constraints |
|---|---|---|---|
| `name` | `string` | yes | non-empty, unique (role PK) |
| `code` | `string` | yes | non-empty, unique |
| `description` | `string` | no | — |
| `permissionIds` | `number[]` | no | array of `Permission.id` |

```json
{
  "name": "ADMIN",
  "code": "admin_code",
  "description": "Administrator role",
  "permissionIds": [1, 2, 3]
}
```

### Response — `201 Created`

```json
{
  "name": "ADMIN",
  "code": "admin_code",
  "description": "Administrator role",
  "createdAt": "2026-08-10T12:00:00.000Z",
  "updatedAt": "2026-08-10T12:00:00.000Z",
  "permissions": [
    { "id": 1, "code": "USER_READ", "module": "user", "description": null, "createdAt": "...", "updatedAt": "..." }
  ]
}
```

### Errors

| Status | Cause |
|---|---|
| `400` | Validation failure (missing `name`/`code`, non-integer `permissionIds`, unknown field) |
| `401` | Missing/invalid access token |
| `403` | Missing `ROLE_WRITE`, or CSRF failed |
| `409` | `name` or `code` already exists |

---

## `GET /api/role`

List roles, paginated, each with its full permission set.

**Permission:** `ROLE_READ`

### Query — `PaginationQueryDto`

| Field | Type | Required | Default |
|---|---|---|---|
| `page` | `number` | no | `1` (min `1`) |
| `limit` | `number` | no | `10` (min `1`) |

Sorted by `name` ascending.

### Response — `200 OK`

```json
{
  "data": [
    {
      "name": "ADMIN",
      "code": "admin_code",
      "description": "Administrator role",
      "createdAt": "2026-08-10T12:00:00.000Z",
      "updatedAt": "2026-08-10T12:00:00.000Z",
      "permissions": [
        { "id": 1, "code": "USER_READ", "module": "user", "description": null, "createdAt": "...", "updatedAt": "..." }
      ]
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
| `403` | Missing `ROLE_READ` |

---

## `GET /api/role/:name`

Fetch one role by name, with its full permission set.

**Permission:** `ROLE_READ`

### Path params

| Param | Type |
|---|---|
| `name` | string — exact match against `Role.name` |

### Response — `200 OK`

Same shape as one item in the list response above.

### Errors

| Status | Cause |
|---|---|
| `401` | Missing/invalid access token |
| `403` | Missing `ROLE_READ` |
| `404` | No role with that name |

---

## `PATCH /api/role/:name`

Update a role's fields and/or its permission set.

**Permission:** `ROLE_WRITE`

### Path params

| Param | Type |
|---|---|
| `name` | string — current `Role.name` to look up |

### Request body — `UpdateRoleDto`

`PartialType(CreateRoleDto)` — every field optional, including `name` itself (renaming a role is supported).

| Field | Type | Required |
|---|---|---|
| `name` | `string` | no — renames the role if provided |
| `code` | `string` | no |
| `description` | `string` | no |
| `permissionIds` | `number[]` | no — if present (even `[]`), fully **replaces** the role's permission set |

```json
{ "description": "Updated description", "permissionIds": [1, 4] }
```

### Behavior notes

- Sending `permissionIds` (including `[]`) deletes all existing `RolePermission` rows for the role and re-inserts the given list; omitting it leaves current permissions untouched.
- Renaming (`name`) works because `UserRole`/`RolePermission` foreign keys cascade via Prisma relation update — the role is looked up by the **old** `name` path param first, then updated.

### Response — `200 OK`

Same shape as `POST /api/role`'s response, reflecting the (possibly renamed) role.

### Errors

| Status | Cause |
|---|---|
| `400` | Validation failure |
| `401` | Missing/invalid access token |
| `403` | Missing `ROLE_WRITE` |
| `404` | No role with the `:name` given in the path |
| `409` | New `name` or `code` collides with another existing role |

---

## `DELETE /api/role/:name`

Delete a role. Cascades `UserRole` and `RolePermission` rows for it (every user holding this role loses it; every permission grant through it is removed).

**Permission:** `ROLE_WRITE`

### Path params

| Param | Type |
|---|---|
| `name` | string |

### Response — `200 OK`

The deleted role row (without the `permissions` join — Prisma's default `delete` return, not re-fetched with includes).

```json
{
  "name": "ADMIN",
  "code": "admin_code",
  "description": "Administrator role",
  "createdAt": "2026-08-10T12:00:00.000Z",
  "updatedAt": "2026-08-10T12:00:00.000Z"
}
```

### Errors

| Status | Cause |
|---|---|
| `401` | Missing/invalid access token |
| `403` | Missing `ROLE_WRITE` |
| `404` | No role with that name |

---

## Summary table

| Method | Path | Permission | Body | Success |
|---|---|---|---|---|
| POST | `/api/role` | `ROLE_WRITE` | `CreateRoleDto` | `201` |
| GET | `/api/role` | `ROLE_READ` | — (query: `PaginationQueryDto`) | `200` |
| GET | `/api/role/:name` | `ROLE_READ` | — | `200` |
| PATCH | `/api/role/:name` | `ROLE_WRITE` | `UpdateRoleDto` | `200` |
| DELETE | `/api/role/:name` | `ROLE_WRITE` | — | `200` |

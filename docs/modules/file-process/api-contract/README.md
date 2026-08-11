# File Process Module — API Contract

Base path: `/api/file-process` (`API_PREFIX` = `api`).

Source: `src/printing/file-process/file-process.controller.ts`, `src/printing/file-process/file-process.service.ts`.

A `FileProcess` row is one uploaded document (and the background job that inks/paginates it). It is the thing a `Print` line item on a `PrintOrder` points at.

## Auth & guards

Most routes here run behind **`PublicAuthGuard`**, not `AuthGuard`:

- If a valid `accessToken` JWT cookie is present, `request.user` is populated and the caller is authenticated.
- If it's missing, invalid, or expired, the request **still proceeds** — as a guest — rather than `401`.
- Identity is then resolved by the `@Owner()` param decorator into an `OwnerContext = { userId?, anonId? }`, sourced **only** from the verified JWT (`userId`) and the httpOnly, server-issued guest-session cookie (`anonId`) — never from the request body or query string.
- The service layer refuses a caller with **neither** identity (`ForbiddenException` → `403`), so "guest allowed" never means "identity optional."

`GET /api/file-process` is the exception: it runs behind `AuthGuard` + `RequirePermissionGuard`, requiring `FILE_PROCESS_READ` — it's the unscoped, cross-tenant admin listing.

Global pipeline shared with every module: `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })`, CSRF (`doubleCsrfProtection`) on non-GET requests, errors normalized to `{ statusCode, message, requestId }` by `AllExceptionsFilter`.

## Ownership model

Every owner-scoped query in this service ANDs in one of:

- `{ userId: owner.userId }` — for a signed-in caller.
- `{ userId: null, anonId: owner.anonId }` — for a guest; the `userId: null` clause stops a guest with a stale/leaked `anonId` from reaching a row that's since been claimed by an account at login.
- Neither present → `403 Forbidden`, not an unfiltered query.

A foreign or nonexistent `id` returns `404`, never `403` — a `403` would confirm the row exists to a caller who doesn't own it.

## Data shape notes

- The response body never includes `fileKey` or `fileUrl` (the R2 object key and the legacy public URL) — those never cross the API boundary directly. Fetch a short-lived signed URL via `GET /:id/download-url` instead.
- `FileProcess.status` is one of `PROCESSING | DONE | FAILED` (see `src/generated/prisma` enum `FileProcessStatus`); a `Print` can only reference a file whose status is `DONE` (enforced in `print-order.service.ts#create`).
- `inkCoveragePct` is a `Float[]`, one entry per page, used by the cost calculator (`src/lib/cost.ts`); `totalPages` is set by the processing worker once the job completes.

---

## `POST /api/file-process`

Upload a document (multipart form, field name `file`) and enqueue it for background processing (page count + ink-coverage extraction).

**Guard:** `PublicAuthGuard` — authenticated or guest.
**Rate limit:** `10` requests / `60s` per caller (`@Throttle`), on top of the per-owner daily quota below.

### Request

`multipart/form-data`, single field `file`.

| Constraint | Value |
|---|---|
| Max file size | `MAX_UPLOAD_MB` env var, default **25 MB** |
| Max files | 1 (`files: 1` in multer limits) |
| Allowed extensions | `.pdf`, `.jpg`, `.jpeg`, `.png`, `.gif`, `.bmp`, `.tif`, `.tiff`, `.webp`, `.docx`, `.xlsx`, `.pptx`, `.odt`, `.ods`, `.odp`, `.doc`, `.xls`, `.ppt` |
| Content check | Magic-byte signature verified against the extension (`assertContentMatchesExtension`) — a renamed `.exe` is rejected even if the extension looks valid |
| Daily quota | `UPLOAD_QUOTA_PER_DAY` env var, default **50** uploads per owner (account or guest) per rolling 24h |

### Behavior notes

- The extension is taken from an allowlist, never parsed from attacker input past the final `.ext` (`invoice.pdf.exe` is rejected as `.exe`).
- The storage key is `uploads/{server-generated-uuid}{ext}` — `file.originalname` never touches the key, only a sanitized copy is kept as the display `fileName`.
- If the upload succeeds but enqueuing the background job fails (e.g. Redis blip), the row is marked `FAILED` and the request returns `503` rather than leaving an orphaned `PROCESSING` row.

### Response — `201 Created`

No file URL is returned — fetch one via `GET /:id/download-url` when actually needed.

```json
{ "id": 42, "queueJobId": "1", "status": "PROCESSING" }
```

### Errors

| Status | Cause |
|---|---|
| `400` | No `file` part in the body; unsupported extension; content doesn't match the claimed extension |
| `403` | Neither signed in nor carrying a usable guest session |
| `413` | File exceeds the size limit (multer) |
| `429` | Throttle (10/min) or the per-owner daily quota exceeded |
| `503` | Enqueueing the processing job failed |

---

## `GET /api/file-process`

Unscoped, cross-tenant listing — every uploader's files. Administrative.

**Permission:** `FILE_PROCESS_READ` (via `AuthGuard` + `RequirePermissionGuard`)

### Query

| Field | Type | Default |
|---|---|---|
| `page` | `number` | `1` |
| `limit` | `number` | `10`, hard-capped at `100` |

### Response — `200 OK`

```json
{
  "data": [
    {
      "id": 42,
      "userId": 1,
      "anonId": null,
      "jobId": "b3f...uuid",
      "fileKey": "uploads/b3f....pdf",
      "fileUrl": null,
      "fileName": "invoice.pdf",
      "inkCoveragePct": [11.2, 8.4],
      "totalPages": 2,
      "status": "DONE",
      "createdAt": "2026-08-10T12:00:00.000Z",
      "updatedAt": "2026-08-10T12:00:05.000Z"
    }
  ],
  "meta": { "total": 1, "page": 1, "limit": 10, "totalPages": 1 }
}
```

> Note: unlike every other endpoint in this module, this admin listing returns the raw Prisma row **including** `fileKey`/`fileUrl` — it is not narrowed to a public-safe select. Restrict `FILE_PROCESS_READ` accordingly.

### Errors

| Status | Cause |
|---|---|
| `401` | Missing/invalid access token |
| `403` | Missing `FILE_PROCESS_READ` |

---

## `GET /api/file-process/mine`

The caller's own uploads.

**Guard:** `PublicAuthGuard`

### Query

Same as above (`page`, `limit`, capped at `100`).

### Response — `200 OK`

Same paginated shape as above, scoped to the caller's own rows via the ownership filter.

### Errors

| Status | Cause |
|---|---|
| `403` | Neither signed in nor carrying a usable guest session |

---

## `GET /api/file-process/:id`

Fetch one upload by id.

**Guard:** `PublicAuthGuard`

### Path params

| Param | Type |
|---|---|
| `id` | integer |

### Response — `200 OK`

A single `FileProcess` row (same shape as one item in the list above).

### Errors

| Status | Cause |
|---|---|
| `400` | `id` is not an integer |
| `403` | Neither signed in nor carrying a usable guest session |
| `404` | Row doesn't exist, or exists but isn't owned by the caller |

---

## `GET /api/file-process/:id/download-url`

Mint a short-lived, presigned download URL for the underlying object.

**Guard:** `PublicAuthGuard`

### Path params

| Param | Type |
|---|---|
| `id` | integer |

### Access rule

Two parties may read the file, and nothing else:

1. its owner (matched by `userId` or `{ userId: null, anonId }`, same as everywhere else in this module), or
2. the operator of the printer the file was sent to — **and only once** the order containing it has a `SUCCESS` payment.

Anyone else gets `404` (not `403` — doesn't confirm the file exists).

### Response — `200 OK`

```json
{ "url": "https://...presigned...", "expiresInSeconds": 300 }
```

For a legacy pre-migration row with no stored object key but a stored public `fileUrl`:

```json
{ "url": "https://legacy-public-url", "expiresInSeconds": null, "legacy": true }
```

### Errors

| Status | Cause |
|---|---|
| `400` | `id` is not an integer |
| `404` | Row doesn't exist, isn't owned/visible to the caller, or has no stored object to download |

---

## `POST /api/file-process/status`

Batch status poll. Owner-scoped so it cannot be used to enumerate the table by walking id ranges — ids the caller doesn't own are silently dropped from the result, never surfaced as an error.

**Guard:** `PublicAuthGuard`

### Request body — `FileProcessStatusDto`

| Field | Type | Required | Constraints |
|---|---|---|---|
| `fileProcessIds` | `number[]` | yes | non-empty, max 100 entries, each a positive integer |

```json
{ "fileProcessIds": [40, 41, 42] }
```

### Response — `200 OK`

An array of the caller's own matching `FileProcess` rows (ids not owned by the caller are simply absent — not an error):

```json
[
  { "id": 42, "status": "DONE", "fileName": "invoice.pdf", "...": "..." }
]
```

### Errors

| Status | Cause |
|---|---|
| `400` | `fileProcessIds` missing, empty, over 100 entries, or contains a non-positive-integer |
| `403` | Neither signed in nor carrying a usable guest session |

---

## `DELETE /api/file-process/:id`

Delete an upload — both the DB row and the underlying object in storage.

**Guard:** `PublicAuthGuard`

### Path params

| Param | Type |
|---|---|
| `id` | integer |

### Behavior notes

- Refused if the file is already part of a `Print` line item on an order (`400`) — deleting a file the shop is about to print, or has already priced, is not allowed. Delete the containing order instead (`DELETE /api/print-order/:id`), which frees the file for reuse.
- The storage object is deleted only **after** the DB row delete succeeds, so a failed row delete never leaves an unreachable orphan object with no record pointing at it.

### Response — `200 OK`

The deleted `FileProcess` row.

### Errors

| Status | Cause |
|---|---|
| `400` | `id` is not an integer; file is already used by an order |
| `403` | Neither signed in nor carrying a usable guest session |
| `404` | Row doesn't exist, or isn't owned by the caller |

---

## Summary table

| Method | Path | Guard | Body | Success |
|---|---|---|---|---|
| POST | `/api/file-process` | `PublicAuthGuard` | multipart `file` | `201` |
| GET | `/api/file-process` | `AuthGuard` + `FILE_PROCESS_READ` | — | `200` |
| GET | `/api/file-process/mine` | `PublicAuthGuard` | — | `200` |
| GET | `/api/file-process/:id` | `PublicAuthGuard` | — | `200` |
| GET | `/api/file-process/:id/download-url` | `PublicAuthGuard` | — | `200` |
| POST | `/api/file-process/status` | `PublicAuthGuard` | `FileProcessStatusDto` | `200` |
| DELETE | `/api/file-process/:id` | `PublicAuthGuard` | — | `200` |

# Print Module — API Contract

Base path: `/api/print` (`API_PREFIX` = `api`).

Source: `src/printing/print/print.controller.ts`, `src/printing/print/print.service.ts`.

A `Print` is one line item inside a `PrintOrder` — the settings and price for a single uploaded file. This controller is **read-only by design**: a `Print` is only ever created or destroyed together with its parent order (`PrintOrderService.create` / cascade on order delete). Standalone create/update/delete would let a caller alter or remove a priced line item on an order that may already be paid for, so those routes don't exist here at all.

## Auth & guards

- `GET /api/print` — cross-tenant admin listing, behind `AuthGuard` + `RequirePermissionGuard`, requiring `PRINT_READ`.
- `GET /api/print/mine` and `GET /api/print/:id` — behind `PublicAuthGuard`, identity resolved via `@Owner()` (see the File Process module's contract for the full `PublicAuthGuard`/`OwnerContext` mechanics — identical here).

Global pipeline shared with every module: `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })`, CSRF on non-GET requests, errors normalized to `{ statusCode, message, requestId }`.

## Ownership model

`Print` has no `userId`/`anonId` column of its own — ownership is always resolved through its parent `PrintOrder`:

- Owner filter: `{ printOrder: { userId: owner.userId } }` for a signed-in caller, or `{ printOrder: { userId: null, anonId: owner.anonId } }` for a guest.
- **`findOne`** additionally uses a **visible filter**: the caller's own prints, **or** — if signed in — prints belonging to orders assigned to a printer they operate, restricted to orders with at least one `SUCCESS` payment. This is what lets a printer operator look up a specific print they're fulfilling.
- No identity at all → `403`. A foreign/nonexistent `id` → `404`, never `403`.

## Response shape

Every endpoint returns a fixed, narrow projection (`PRINT_SELECT`) — never the raw Prisma row:

```ts
{
  id, printOrderId, fileProcessId, name, copies,
  sides, printColor, printPages, pageRange, pagesPerSlide, cost,
  fileProcess: { id, fileName, status, totalPages }
}
```

Note the nested `fileProcess` is deliberately narrow: never `fileKey` or `fileUrl`. The only way to fetch the actual bytes remains `GET /api/file-process/:id/download-url`, which re-authorizes independently before signing a URL.

- `sides`: `SINGLE_SIDED | DOUBLE_SIDED`
- `printColor`: `B_W | COLOR`
- `printPages`: `ALL | CUSTOM`
- `cost`: integer, in Tk (Bangladeshi Taka), the priced-and-persisted amount for this line item (excludes the order-level platform fee)

---

## `GET /api/print`

Unscoped, cross-tenant listing — every customer's line items. Administrative.

**Permission:** `PRINT_READ`

### Query

| Field | Type | Default |
|---|---|---|
| `page` | `number` | `1` |
| `limit` | `number` | `10`, hard-capped at `100` |

Sorted by `id` descending.

### Response — `200 OK`

```json
{
  "data": [
    {
      "id": 7,
      "printOrderId": 3,
      "fileProcessId": 42,
      "name": "invoice.pdf",
      "copies": 2,
      "sides": "SINGLE_SIDED",
      "printColor": "B_W",
      "printPages": "ALL",
      "pageRange": null,
      "pagesPerSlide": 1,
      "cost": 20,
      "fileProcess": { "id": 42, "fileName": "invoice.pdf", "status": "DONE", "totalPages": 2 }
    }
  ],
  "meta": { "total": 1, "page": 1, "limit": 10, "totalPages": 1 }
}
```

### Errors

| Status | Cause |
|---|---|
| `401` | Missing/invalid access token |
| `403` | Missing `PRINT_READ` |

---

## `GET /api/print/mine`

The caller's own print line items, across all their orders.

**Guard:** `PublicAuthGuard`

### Query

Same as above (`page`, `limit`, capped at `100`).

### Response — `200 OK`

Same paginated shape, scoped via the owner filter (through the parent `printOrder`).

### Errors

| Status | Cause |
|---|---|
| `403` | Neither signed in nor carrying a usable guest session |

---

## `GET /api/print/:id`

Fetch one print line item by id.

**Guard:** `PublicAuthGuard`

### Path params

| Param | Type |
|---|---|
| `id` | integer |

### Access rule

Visible to: the print's owner, **or** — for a signed-in caller — the operator of the printer fulfilling the parent order, if that order has a `SUCCESS` payment.

### Response — `200 OK`

Single item, same shape as one row in the list responses.

### Errors

| Status | Cause |
|---|---|
| `400` | `id` is not an integer |
| `403` | Neither signed in nor carrying a usable guest session |
| `404` | Row doesn't exist, or isn't visible to the caller |

---

## Summary table

| Method | Path | Guard | Body | Success |
|---|---|---|---|---|
| GET | `/api/print` | `AuthGuard` + `PRINT_READ` | — | `200` |
| GET | `/api/print/mine` | `PublicAuthGuard` | — | `200` |
| GET | `/api/print/:id` | `PublicAuthGuard` | — | `200` |

There is no POST, PATCH, or DELETE on this resource — see `docs/modules/print-order/api-contract/README.md` for how line items are created (as part of order creation) and removed (as part of order cancellation).

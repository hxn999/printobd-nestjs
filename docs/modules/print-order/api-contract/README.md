# Print Order Module — API Contract

Base path: `/api/print-order` (`API_PREFIX` = `api`).

Source: `src/printing/print-order/print-order.controller.ts`, `src/printing/print-order/print-order.service.ts`.

A `PrintOrder` is a customer's purchase: one or more `Print` line items, a printer to fulfil them, and the payment session that gates fulfillment. This is the busiest module — it covers the customer-facing checkout flow, the printer-operator fulfillment flow, and the print client's live telemetry.

## Auth & guards, by route

| Route | Guard | Identity source |
|---|---|---|
| `POST /` | `PublicAuthGuard` | `@Owner()` — account or guest |
| `GET /` | `AuthGuard` + `RequirePermissionGuard` (`PRINT_ORDER_READ`) | JWT (admin) |
| `GET /my-prints` | `PublicAuthGuard` | `@Owner()` |
| `GET /my-printer-orders` | `AuthGuard` | JWT (`req.user.id`) |
| `POST /update-status` | `AuthGuard` | JWT (`req.user.id`) |
| `POST /:id/progress` | `AuthGuard` | JWT (`req.user.id`) — the print client authenticates as the printer-connected user |
| `GET /:id/details` | `AuthGuard` + `RequirePermissionGuard` (`PRINT_ORDER_READ`) | JWT (admin) |
| `GET /:id` | `PublicAuthGuard` | `@Owner()` |
| `DELETE /:id` | `PublicAuthGuard` | `@Owner()` |

No route in this controller reads `userId`/`anonId` from a request body or query string — identity comes only from a verified JWT or the httpOnly guest-session cookie, via `@Owner()` or `AuthGuard`'s `request.user`.

Global pipeline shared with every module: `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })` — **except** `POST /:id/progress`, which relaxes `forbidNonWhitelisted: false` because its caller is a Go binary on an unattended machine that ships on its own release schedule; a newer client field must not start 400ing against an older backend. CSRF applies to all non-GET requests. Errors are normalized to `{ statusCode, message, requestId }`.

## Ownership model

- **Owner filter** (`create`, `findMine`, `cancel`): `{ userId }` for a signed-in caller, `{ userId: null, anonId }` for a guest, `403` for neither.
- **Visible filter** (`findOne`): owner filter, **OR** — if signed in — orders assigned to a printer the caller operates that have at least one `SUCCESS` payment (the printer-operator's fulfillment view).
- A foreign/nonexistent `id` is `404` everywhere, never `403`.
- `cancel` uses the plain owner filter, not the visible filter — a printer operator can *see* an order they fulfil, but only the owner can cancel it.

## Order lifecycle

```
AWAITING_PAYMENT --(verified payment)--> RECEIVED --> PRINTED --> SENT
```

- **Forward-only.** A printer operator can move an order to any status at or beyond its current rank via `POST /update-status`; moving it backward is rejected. Setting the *same* status again is allowed (idempotent retries).
- `AWAITING_PAYMENT` is not a settable target anywhere in this API — it's written only at order creation, and the only path that promotes an order out of it is server-to-server payment verification (see the Payments module). `POST /update-status` explicitly refuses to touch any order still in `AWAITING_PAYMENT`.
- Separately, `PrintOrderProgress` (written by `POST /:id/progress`) is the print client's own live job state — `CLAIMED | DOWNLOADING | PRINTING | BANNER | DONE | FAILED | NEEDS_ATTENTION` — and moves independently, in both directions. It is not `PrintOrderStatus` and never writes it.

## Response shape notes

- Payment data is always narrowed to `PAYMENT_SUMMARY_SELECT`: `{ id, status, amount, currency, paidAt, createdAt }`. Raw gateway fields (`initResponse`, `callbackPayload`, `validationResponse`, `gatewayPageUrl`, `cardType`, `riskLevel`, `bankTranId`, etc.) never leave this API.
- `findPrinterOrders` additionally narrows each print's nested `fileProcess` to `{ totalPages, inkCoveragePct }` and flattens those two fields onto the print itself — never `fileKey`/`fileUrl`.
- `findOneForAdmin` (`GET /:id/details`) narrows the nested `fileProcess` to the processing facts — `{ id, jobId, fileName, status, totalPages, inkCoveragePct, createdAt, updatedAt }` — under the same rule: no `fileKey`/`fileUrl`/`printableKey`, ever.
- `platformFee` is an integer taken from the **active rate card** and added once on top of the summed, rounded per-print costs. It is copied onto the order at creation, not read back at charge time, so a price change cannot alter what an existing order costs. The order also records `rateCardId` — the card that priced it. See the [Pricing module](../../pricing/api-contract/README.md).

---

## `POST /api/print-order`

Create an order from one or more of the caller's own (already-processed) uploads, price it, and open an aamarPay payment session.

**Guard:** `PublicAuthGuard`

### Request body — `CreatePrintOrderDto`

| Field | Type | Required | Constraints |
|---|---|---|---|
| `printerId` | `number` | yes | positive integer; must reference an existing printer with a connected operator |
| `name` | `string` | yes | non-empty |
| `prints` | `CreatePrintDto[]` | yes | non-empty, max **50** entries |

`CreatePrintDto`:

| Field | Type | Required | Constraints |
|---|---|---|---|
| `fileProcessId` | `number` | yes | must reference one of the caller's own `FileProcess` rows, `status: DONE`; each id may appear **at most once** across the whole request (a file backs at most one print, ever) |
| `name` | `string` | yes | non-empty |
| `copies` | `number` | no | default `1`, min `1` |
| `sides` | `SINGLE_SIDED \| DOUBLE_SIDED` | no | default `SINGLE_SIDED` |
| `printColor` | `B_W \| COLOR` | no | default `B_W` |
| `printPages` | `ALL \| CUSTOM` | no | default `ALL` |
| `pageRange` | `string` | no | max 200 chars; parsed by `src/lib/cost.ts#parsePageRange`, malformed input → `400` |
| `pagesPerSlide` | `number` | no | default `1`, min `1`, max `16` |

```json
{
  "printerId": 3,
  "name": "My print job",
  "prints": [
    {
      "fileProcessId": 42,
      "name": "invoice.pdf",
      "copies": 2,
      "sides": "DOUBLE_SIDED",
      "printColor": "B_W",
      "printPages": "CUSTOM",
      "pageRange": "1-5,8"
    }
  ]
}
```

> `userId`/`anonId` are deliberately **not** fields on this DTO — sending them has no effect; ownership comes only from `@Owner()`.

### Validation sequence (in order)

1. `printerId` must reference an existing printer → `404`.
2. That printer's `state` must be `ONLINE` → `400`. `DRAINING` (closed to new business, still finishing its paid queue) and `OFFLINE` (out of service) both refuse, with different messages — see [Printer state](../../printer/api-contract/README.md#printer-state). Checked before everything below it, so a shop that has deliberately closed is reported as closed rather than as having no operator or as low on paper.
3. The printer must have a non-null connected operator (otherwise nothing could ever fulfil or even cancel the order) → `400`.
4. Every `fileProcessId` must be unique within the request → `400`.
5. Every `fileProcessId` must resolve to a `FileProcess` the **caller owns** → `404` (same message whether the row is absent or belongs to someone else — a distinct `403` would confirm the id exists).
6. Every referenced file must have `status: DONE` (finished background processing) → `400`.
7. No referenced file may already back a `Print` on another order → `400`, naming the offending ids.
8. Cost is computed server-side per print (`src/lib/cost.ts`) from the file's persisted `totalPages`/`inkCoveragePct` — client-sent price hints don't exist in this DTO at all.
9. **The printer must be holding enough paper** to finish the order without dropping below its reserve → `400`. See below.

### Paper availability

The printer's paper is two **independent pools** — plain pages and blue banner pages — and the order must clear the reserve on both:

```
plainSheetsRequired  = Σ sheetsForPrint(print)
bannerSheetsRequired = 1                             # fixed, once per order

plainAvailable  = printer.storedPlainPages  − (plain sheets owed by committed, undeducted orders)
bannerAvailable = printer.storedBannerPages − (banner sheets owed by committed, undeducted orders)

accepted  ⟺  plainAvailable  − plainSheetsRequired  >= printer.minPlainPageThreshold
         AND bannerAvailable − bannerSheetsRequired >= printer.minBannerPageThreshold
```

The plain check runs first — an order short on both pools is refused with the plain-pool message.

**Sheets, not printed sides.** A `DOUBLE_SIDED` print puts two sides on one piece of paper, so `sheetsForPrint` is `ceil(physicalSides / 2)` for duplex and `physicalSides` for simplex, then `× copies`. The rounding is per copy — 4 copies of a 3-side duplex job is 8 sheets, not 6.

**The banner counts once per order**, not once per print, and is drawn from its own pool: it is the separator sheet carrying `serialNo`, and there is one serial per order however many files it names. `plainSheetsRequired` and `bannerSheetsRequired` are frozen onto the order at creation, the same way `platformFee` is, so a later change to how the banner is costed cannot retroactively change what an in-flight order owes.

**Committed orders hold their paper.** An order that is paid but not yet printed has claimed its sheets from both pools — it just has not taken them out of the tray. Those sheets are subtracted from what a new order may use, so a burst of orders cannot all be accepted against the same stock. `AWAITING_PAYMENT` orders are deliberately **excluded**: they are unfulfillable by construction and mostly abandoned checkouts, and letting one hold paper hostage would take a shop offline for nothing.

Each reserve is **inclusive** — landing exactly on `minPlainPageThreshold`/`minBannerPageThreshold` is accepted. With a plain threshold of 30 and a 4-sheet order: 34 stored → accepted (leaves exactly 30); 33 stored → refused (would leave 29).

The check runs **before** the order row is created and therefore before the payment gateway is ever contacted: an order that cannot be printed must never take the customer's money.

> **Known race.** The availability read and the order write are not serialised, so two orders placed in the same instant can both pass against the same last sheets. The window is small and the failure mode is a job that waits for a refill rather than a mischarge; locking the printer row would close it and serialise every order on a shop behind one lock, which is worse.
>
> **Rollout note.** `storedBannerPages` starts at `0` on every existing printer — there was no banner pool before this feature. Every printer needs its banner stock entered through `POST /api/printer/:id/banner-paper` (or a `PATCH`) before it can accept orders again, even if its plain-page tray is already full.

### Response — `201 Created`

```json
{
  "orderId": 15,
  "paymentId": 101,
  "tranId": "TXN-abc123",
  "gateway_url": "https://sandbox.aamarpay.com/..."
}
```

### Behavior notes

- The order is created in status `AWAITING_PAYMENT` — unfulfillable by construction — **before** the payment session is opened.
- If opening the payment session fails, the order row **survives** (it's harmless in `AWAITING_PAYMENT` and invisible to every printer-facing query); the request fails with `503` (gateway unreachable) or the underlying `400`, and the client can retry payment, or call `DELETE /:id` to abandon it.
- A race where two concurrent requests claim the same file is caught and reported as a `400`, not a raw constraint-violation `500`.

### Errors

| Status | Cause |
|---|---|
| `400` | Validation failure; **printer is `DRAINING` or `OFFLINE`**; duplicate `fileProcessId` within the request; a referenced file not yet `DONE`; a referenced file already used by another order; printer has no connected operator; **printer does not have enough paper** (message names the sheets needed and the sheets available above the reserve); concurrent claim race on a file |
| `403` | Neither signed in nor carrying a usable guest session |
| `404` | `printerId` doesn't exist; one or more `fileProcessId`s don't exist or aren't owned by the caller |
| `503` | Payment gateway session could not be opened (order is preserved; retry payment or cancel) |

---

## `GET /api/print-order`

Unscoped, cross-tenant listing — every customer's orders. Administrative.

**Permission:** `PRINT_ORDER_READ`

### Query

| Field | Type | Default |
|---|---|---|
| `page` | `number` | `1` |
| `limit` | `number` | `10`, hard-capped at `100` |

### Response — `200 OK`

Each order includes `prints` (full rows) and `payments` (narrowed to the summary select).

```json
{
  "data": [
    {
      "id": 15,
      "userId": 1,
      "anonId": null,
      "printerId": 3,
      "name": "My print job",
      "status": "AWAITING_PAYMENT",
      "platformFee": 1,
      "plainSheetsRequired": 6,
      "bannerSheetsRequired": 1,
      "paperDeductedAt": null,
      "createdAt": "2026-08-10T12:00:00.000Z",
      "serialDate": null,
      "serialSeq": null,
      "serialNo": null,
      "prints": [ { "id": 7, "printOrderId": 15, "...": "..." } ],
      "payments": [ { "id": 101, "status": "INITIATED", "amount": "21.00", "currency": "BDT", "paidAt": null, "createdAt": "..." } ]
    }
  ],
  "meta": { "total": 1, "page": 1, "limit": 10, "totalPages": 1 }
}
```

### Errors

| Status | Cause |
|---|---|
| `401` | Missing/invalid access token |
| `403` | Missing `PRINT_ORDER_READ` |

---

## `GET /api/print-order/my-prints`

The caller's own orders.

**Guard:** `PublicAuthGuard`

### Query

Same as above (`page`, `limit`, capped at `100`).

### Response — `200 OK`

Same paginated shape as `GET /`, but without `payments` in each row (only `prints` is included) and scoped via the owner filter.

### Errors

| Status | Cause |
|---|---|
| `403` | Neither signed in nor carrying a usable guest session |

---

## `GET /api/print-order/my-printer-orders`

The orders for the printer the caller operates that **still need printing** — i.e. orders assigned to their printer in status `RECEIVED` **and** carrying a `SUCCESS` payment (both conditions checked independently; the redundancy is deliberate).

The status filter was previously `{ not: 'AWAITING_PAYMENT' }`, which also matched `PRINTED` and `SENT` — so every poll handed the print client work it had already done. `RECEIVED` is the only status that means "paid for, not yet printed"; the shop moves an order out of it via `POST /update-status`, which is what removes it from this queue.

> **An `OFFLINE` printer polls empty.** If the printer's [`state`](../../printer/api-contract/README.md#printer-state) is `OFFLINE` this returns an empty page — `{ "data": [], "meta": { "total": 0, ... } }` — regardless of what is actually queued. It is a normal `200`, not a `403`: the client polls on a loop, and a machine being out of service is a state to poll during, not an error to retry against. `DRAINING` does **not** affect this route — that state exists precisely so a closed shop can still finish the work people paid for.

**Guard:** `AuthGuard`

### Query

| Field | Type | Default |
|---|---|---|
| `page` | `number` | `1` |
| `limit` | `number` | `10`, hard-capped at `100` |

### Response — `200 OK`

Each order includes `prints` (with `totalPages`/`inkCoveragePct` flattened in from the file, never `fileKey`/`fileUrl`), `payments` (summary select), and `progress` (the live `PrintOrderProgress` row, if any).

```json
{
  "data": [
    {
      "id": 15,
      "status": "RECEIVED",
      "prints": [
        {
          "id": 7,
          "name": "invoice.pdf",
          "cost": 20,
          "totalPages": 2,
          "inkCoveragePct": [11.2, 8.4],
          "...": "..."
        }
      ],
      "payments": [ { "id": 101, "status": "SUCCESS", "...": "..." } ],
      "progress": { "state": "PRINTING", "chunksDone": 3, "chunksTotal": 10, "sheetsDone": 3, "...": "..." }
    }
  ],
  "meta": { "total": 1, "page": 1, "limit": 10, "totalPages": 1 }
}
```

### Errors

| Status | Cause |
|---|---|
| `401` | Missing/invalid access token |
| `404` | No printer is connected to the caller's account |

---

## `POST /api/print-order/update-status`

Bulk, all-or-nothing status update for orders the caller's printer fulfils.

**Guard:** `AuthGuard`

### Request body — `BulkUpdateOrderStatusDto`

| Field | Type | Required |
|---|---|---|
| `orderStatus` | `OrderStatusUpdateDto[]` | yes |

`OrderStatusUpdateDto`:

| Field | Type | Constraints |
|---|---|---|
| `id` | `number` | order id |
| `status` | `RECEIVED \| PRINTED \| SENT` | **`AWAITING_PAYMENT` is not a valid target** — omitted from the enum on purpose |

```json
{ "orderStatus": [ { "id": 15, "status": "PRINTED" }, { "id": 16, "status": "SENT" } ] }
```

### Validation sequence (all-or-nothing — any failure rejects the whole batch)

1. No order id may repeat within the batch → `400`.
2. Every order id must exist → `404` if any is missing.
3. Every order must belong to the caller's printer → `403`, naming the unowned ids.
4. No order in the batch may currently be `AWAITING_PAYMENT` → `403`, naming the unpaid ids.
5. No requested transition may move an order backward in rank (`AWAITING_PAYMENT(0) < RECEIVED(1) < PRINTED(2) < SENT(3)`) → `400`; same-status "moves" are allowed (idempotent).
6. Each write is applied as a conditional `updateMany` (id + printer + current-status-at-or-below-target) inside a transaction — if any row was concurrently changed out from under the batch (count `0`), the whole transaction is rolled back and the request fails with `400` rather than silently applying a partial batch.

### Side effect — printer paper is deducted here

Moving an order to **`PRINTED` or `SENT`** subtracts its `plainSheetsRequired` from `Printer.storedPlainPages` and its `bannerSheetsRequired` from `Printer.storedBannerPages`, in the same transaction as the status write. Both pools move together — one order, one claim.

- **`SENT` as well as `PRINTED`**, because `RECEIVED → SENT` is a legal move that skips `PRINTED` entirely, and that order consumed paper just the same.
- **Exactly once, forever.** The deduction is guarded on `PrintOrder.paperDeductedAt IS NULL`, not on the status transition — that transition is deliberately idempotent (re-sending a status you already sent is a success, not a `400`), so keying the decrement off it would subtract the sheets again on every retry. The first call claims the row and stamps the timestamp; every later call matches nothing and changes no stock. An order that goes `PRINTED` then `SENT` is deducted once, at `PRINTED`.
- **Nothing is deducted if the batch rolls back** — the two writes share the transaction.
- Both `storedPlainPages` and `storedBannerPages` **may go negative.** A machine that printed on paper the backend did not know about is a real state; clamping at zero would hide it. The placement check reads a negative value as "no paper available", which is the correct response.

Clients do not opt into this and cannot suppress it. Refill through [`POST /api/printer/:id/paper`](../../printer/api-contract/README.md) (plain) and [`POST /api/printer/:id/banner-paper`](../../printer/api-contract/README.md) (banner).

### Response — `200 OK`

```json
{ "success": true, "updatedCount": 2 }
```

### Errors

| Status | Cause |
|---|---|
| `400` | Duplicate order id in batch; backward status transition requested; a row changed concurrently mid-batch |
| `401` | Missing/invalid access token |
| `403` | One or more orders don't belong to the caller's printer; one or more orders are still `AWAITING_PAYMENT` |
| `404` | No printer connected to the caller's account; one or more order ids don't exist |

---

## `POST /api/print-order/:id/progress`

Live job telemetry from the print client (a Go binary running on the shop's machine), reported as the job is worked. **Does not** touch `PrintOrder.status` — see the lifecycle note above.

**Guard:** `AuthGuard`
**Validation:** `whitelist: true`, but `forbidNonWhitelisted: false` — unknown fields from a newer client build are silently dropped, not rejected.

### Path params

| Param | Type |
|---|---|
| `id` | integer — the `PrintOrder` id |

### Request body — `ReportProgressDto` (snake_case, matching the Go client's wire format)

| Field | Type | Required | Notes |
|---|---|---|---|
| `device_id` | `string` | yes | max 255 chars; resolved against the caller's printer via `DeviceIdentityService` |
| `status` | `string` | yes | max 32 chars; free string — vocabulary is `CLAIMED \| DOWNLOADING \| PRINTING \| BANNER \| DONE \| FAILED \| NEEDS_ATTENTION` but not enum-validated (the device ships independently) |
| `attention_reason` | `string` | no | max 64 chars; e.g. `OUT_OF_PAPER`, `PAPER_JAM`; omitting/blanking it **clears** any previously stored reason |
| `chunks_done` | `number` | no | min `0` |
| `chunks_total` | `number` | no | min `0` |
| `sheets_done` | `number` | no | min `0` |

```json
{
  "device_id": "machine-abc123",
  "status": "PRINTING",
  "chunks_done": 3,
  "chunks_total": 10,
  "sheets_done": 3
}
```

### Access rule

The order must belong to the printer the resolved device is attached to, **and** must have left `AWAITING_PAYMENT` with a `SUCCESS` payment — same clause used by `my-printer-orders`. A mismatch is `404`, not `403` — this must not become a way to probe which unpaid orders exist on a printer.

### Response — `204 No Content`

### Errors

| Status | Cause |
|---|---|
| `400` | Validation failure on whitelisted fields |
| `401` | Missing/invalid access token |
| `404` | Device/order doesn't resolve to the caller's printer, or the order is unpaid/nonexistent |

---

## `GET /api/print-order/:id/details`

Everything about one order, for an operator who has to answer a question about it — most often *why does this cost this much*.

**Permission:** `PRINT_ORDER_READ`

Unscoped and cross-tenant, like `GET /`, and deliberately **not** a widening of `GET /:id` below. That route is scoped to the owner (or the operator of the printer fulfilling the order), so an administrator opening a customer's order there gets a `404`. The split mirrors `GET /` versus `GET /my-prints`: one route answers "what is this customer entitled to see about their own order", this one answers "what did we charge, and why".

### Path params

| Param | Type |
|---|---|
| `id` | integer |

### What it carries that the listing does not

1. **The `fileProcess` behind each line item** — narrowed to the processing facts (`id`, `jobId`, `fileName`, `status`, `totalPages`, `inkCoveragePct`, `createdAt`, `updatedAt`). Never `fileKey` / `fileUrl` / `printableKey`: an R2 object key does not leave this API, and `GET /file-process/:id/download-url` stays the only path to the bytes. `inkCoveragePct` is the field this route exists for — it decides the rate tier every printed side is billed at, and before this route it was reachable from no admin-scoped endpoint at all.
2. **The order's own rate card**, resolved from `rateCardId` — not the active one. A published card is immutable and every order records which card priced it, so this stays correct after a price change, which is exactly when someone asks.
3. **A per-side cost breakdown** from `explainCostWithCoverages` (`src/lib/cost.ts`) — the same function whose `.total` charged the customer. `calculateCostWithCoverages` is now a thin read of it, so the number and its explanation cannot drift apart.

### The breakdown explains the price, it is not the price

`Print.cost` is what was charged and is returned untouched. `recomputedCost` sits beside it, with `matchesStoredCost` false where the two disagree — a coverage array rewritten by a reprocess, say. The stored number still stands; rendering the recomputed one as "the price" would make this display a second, unauthoritative pricing engine.

Anything unpriceable is reported, never thrown: `breakdown` is `null` and `breakdownUnavailableReason` says why (no `rateCardId`, deleted upload, a page range that no longer selects a page). A read-only admin screen must not 500 on history the database no longer holds intact.

### Response — `200 OK`

```jsonc
{
  "id": 15,
  "userId": 1,
  "printerId": 3,
  "name": "My print job",
  "status": "RECEIVED",
  "platformFee": 1,
  "rateCardId": 4,
  "serialNo": "08-100",
  "createdAt": "2026-08-10T12:00:00.000Z",

  "printer": {
    "id": 3, "name": "Printer A", "state": "ONLINE",
    "printingPoint": { "id": 2, "name": "Library", "varsity": { "id": 1, "name": "BUET" } }
  },
  "user": { "id": 1, "email": "a@b.com", "fullName": "A B" },
  "payments": [ { "id": 101, "status": "SUCCESS", "amount": "13.00", "currency": "BDT", "paidAt": "...", "createdAt": "..." } ],
  "progress": { "state": "PRINTING", "chunksDone": 1, "chunksTotal": 3, "sheetsDone": 2, "attentionReason": null },

  "rateCard": {
    "id": 4, "platformFee": 1, "tier0MaxPct": 10, "tier1MaxPct": 50,
    "rates": { "B_W_SINGLE_SIDED": [1, 2, 3], "B_W_DOUBLE_SIDED": [1, 2, 3], "COLOR_SINGLE_SIDED": [2, 4, 6], "COLOR_DOUBLE_SIDED": [2, 4, 6] }
  },

  "prints": [
    {
      "id": 7, "printOrderId": 15, "fileProcessId": 11, "name": "doc",
      "copies": 2, "sides": "SINGLE_SIDED", "printColor": "B_W",
      "printPages": "ALL", "pageRange": null, "pagesPerSlide": 1,
      "cost": 12,

      "fileProcess": {
        "id": 11, "jobId": "job-11", "fileName": "doc.pdf", "status": "DONE",
        "totalPages": 3, "inkCoveragePct": [0.05, 0.2, 0.6],
        "createdAt": "...", "updatedAt": "..."
      },

      "breakdown": {
        "rateCardId": 4, "tier0MaxPct": 10, "tier1MaxPct": 50,
        "rateKey": "B_W_SINGLE_SIDED", "rates": [1, 2, 3],
        "totalPages": 3,
        "selectedPages": [1, 2, 3],
        "pageCoveragePct": [5, 20, 60],      // 0–100, as pricing saw them
        "pageCoverageKnown": [true, true, true],
        "pagesPerSlide": 1,
        "sides": [
          { "side": 1, "pages": [1], "coveragePct": 5,  "tier": 0, "ratedAs": "SINGLE_SIDED", "rate": 1 },
          { "side": 2, "pages": [2], "coveragePct": 20, "tier": 1, "ratedAs": "SINGLE_SIDED", "rate": 2 },
          { "side": 3, "pages": [3], "coveragePct": 60, "tier": 2, "ratedAs": "SINGLE_SIDED", "rate": 3 }
        ],
        "sheetsPerCopy": 3,
        "costPerCopy": 6,
        "copies": 2,
        "total": 12,
        "lastSideBilledSingle": false
      },
      "breakdownUnavailableReason": null,
      "recomputedCost": 12,
      "matchesStoredCost": true
    }
  ],

  "totals": {
    "printsCost": 12,          // summed, already-rounded Print.cost
    "platformFee": 1,          // frozen on the order, not read back from the card
    "total": 13,
    "recomputedPrintsCost": 12,
    "recomputedTotal": 13,
    "matchesStored": true
  },

  "paper": {
    "plainSheetsRequired": 6,
    "bannerSheetsRequired": 1,
    "totalSheetsRequired": 7,
    "paperDeductedAt": null    // null while the order still owes its paper
  }
}
```

Field-level notes on the breakdown:

| Field | Meaning |
|---|---|
| `sides` | The unit the price is computed in. Under N-up several source pages share a side; under duplex two sides share a sheet. A per-page display would misdescribe exactly the jobs someone asks about. |
| `sides[].coveragePct` | The sum of the side's page coverages divided by `pagesPerSlide` — **not** by how many pages landed on it, so a partial final slide is cheaper. Reproduces what the customer was charged rather than tidying it up. |
| `sides[].ratedAs` | The row the side billed from. `SINGLE_SIDED` on the last side of an odd-length duplex job — that sheet has a blank back and went through the machine single-sided. |
| `pageCoveragePct` | What pricing *saw*, not what the worker wrote: 0–100, padded to `totalPages`, with anything missing or unparseable already defaulted to 100. |
| `pageCoverageKnown` | `false` where the entry above is that default rather than a measurement — i.e. where the customer paid top tier for want of data. |

### Errors

| Status | Cause |
|---|---|
| `400` | `id` is not an integer |
| `401` | Missing/invalid access token |
| `403` | Missing `PRINT_ORDER_READ` |
| `404` | Order doesn't exist |

---

## `GET /api/print-order/:id`

Fetch one order.

**Guard:** `PublicAuthGuard`

### Path params

| Param | Type |
|---|---|
| `id` | integer |

### Access rule

Visible filter: the caller's own order, **or** — if signed in — an order assigned to a printer they operate that has a `SUCCESS` payment.

### Response — `200 OK`

Includes `prints`, `payments` (summary select), and `progress` (the live `PrintOrderProgress` row, if any — the customer's own view of "how far along is my job").

### Errors

| Status | Cause |
|---|---|
| `400` | `id` is not an integer |
| `403` | Neither signed in nor carrying a usable guest session |
| `404` | Order doesn't exist, or isn't visible to the caller |

---

## `DELETE /api/print-order/:id`

Cancel/abandon an order, releasing its files for reuse. Owner-only (a printer operator can *see* an order, never delete one).

**Guard:** `PublicAuthGuard`

### Path params

| Param | Type |
|---|---|
| `id` | integer |

### Refusal conditions (checked under a row lock, so a concurrent payment can't race the cancel)

| Condition | Result |
|---|---|
| Order status is not `AWAITING_PAYMENT` | `400` — already paid for, can't be cancelled |
| Any payment on the order has `status: SUCCESS` | `400` — money moved, there's no refund path; the order is owed to the customer |
| Any payment is `PENDING` and younger than the abandonment deadline (`ABANDONED_AFTER_MS`) | `400` — the checkout session is still live at the gateway; finish or let it expire first |

### Behavior notes

- On success, the order (and its `Print` rows, which cascade) is deleted, freeing every referenced `FileProcess` to be used in a new order without re-uploading or spending quota again.
- `releasedFileProcessIds` in the response is the client's cue to re-offer those uploads rather than prompt for a fresh one.

### Response — `200 OK`

```json
{ "success": true, "releasedFileProcessIds": [42] }
```

### Errors

| Status | Cause |
|---|---|
| `400` | Order already paid; has a successful payment; has a still-live pending payment session |
| `403` | Neither signed in nor carrying a usable guest session |
| `404` | Order doesn't exist, or isn't owned by the caller |

---

## Summary table

| Method | Path | Guard | Body | Success |
|---|---|---|---|---|
| POST | `/api/print-order` | `PublicAuthGuard` | `CreatePrintOrderDto` | `201` |
| GET | `/api/print-order` | `AuthGuard` + `PRINT_ORDER_READ` | — | `200` |
| GET | `/api/print-order/my-prints` | `PublicAuthGuard` | — | `200` |
| GET | `/api/print-order/my-printer-orders` | `AuthGuard` | — | `200` |
| POST | `/api/print-order/update-status` | `AuthGuard` | `BulkUpdateOrderStatusDto` | `200` |
| POST | `/api/print-order/:id/progress` | `AuthGuard` | `ReportProgressDto` | `204` |
| GET | `/api/print-order/:id/details` | `AuthGuard` + `PRINT_ORDER_READ` | — | `200` |
| GET | `/api/print-order/:id` | `PublicAuthGuard` | — | `200` |
| DELETE | `/api/print-order/:id` | `PublicAuthGuard` | — | `200` |

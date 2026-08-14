# Printing Domain

This directory contains everything related to turning a user-uploaded document into a
paid, priced, and trackable print job. It is split into NestJS modules that map onto
the phases of the workflow:

| Module         | Route prefix    | Responsibility                                                             |
| -------------- | --------------- | -------------------------------------------------------------------------- |
| `file-process` | `/file-process` | Upload a file, analyze it asynchronously (page count + ink coverage).      |
| `print-order`  | `/print-order`  | Turn analyzed files into a priced order, take payment, track fulfilment.   |
| `print`        | `/print`        | Placeholder / scaffolding for an individual print entity (not yet built).  |
| `pricing`      | `/pricing`      | Rate cards: the versioned price list every order is charged against.       |
| `feedback`     | `/feedback`     | What the customer thought, linked to the order it is about.                |

## End-to-end flow

```
        ┌──────────────┐   upload    ┌──────────────────┐
  user  │  frontend    │────────────▶│  FileProcess     │  POST /file-process
        └──────────────┘             │  (status=        │  (multipart file)
               ▲                     │   PROCESSING)    │
               │ poll status         └────────┬─────────┘
               │                              │ enqueue "process-file"
               │                    ┌──────────▼─────────┐
               │                    │  BullMQ / Redis    │
               │                    │  "file-process"    │
               │                    └──────────┬─────────┘
               │                               │ picked up by worker
               │                    ┌──────────▼─────────┐
               │                    │  processor.ts      │  download → Ghostscript
               │                    │  (worker process)  │  rasterize → sharp pixel count
               │                    └──────────┬─────────┘
               │  status=DONE                  │ writes inkCoveragePct[] + totalPages
               │  totalPages, coverage         │ status = DONE / FAILED
               │◀──────────────────────────────┘
               │
               │  create order (references FileProcess ids)
               ▼
        ┌──────────────────┐  cost calc   ┌──────────────────┐
        │  PrintOrder      │─────────────▶│  lib/cost.ts     │  per-page coverage → rate tiers
        │  (status=        │              └──────────────────┘
        │   RECEIVED)      │  create payment session
        └────────┬─────────┘─────────────▶  PaymentsService (aamarPay)
                 │
                 │ returns { orderId, paymentId, tranId, gateway_url }
                 ▼
        user redirected to aamarPay gateway → pays → payment webhook marks SUCCESS
                 │
                 ▼
        printer operator sees paid orders (my-printer-orders) and
        advances status: RECEIVED → PRINTED → SENT
```

---

## 1. `file-process` — upload & asynchronous analysis

The job of this module is to accept an arbitrary document, store it, and kick off a
background job that measures **how many pages** it has and **how much ink each page
uses**. Those two numbers are what the pricing engine later needs.

### Controller (`file-process.controller.ts`)

| Method & path              | Description                                                                 |
| -------------------------- | --------------------------------------------------------------------------- |
| `POST /file-process`       | Multipart upload (`file` field). Optional `?anonId=` for anonymous users. Uploads to R2 and enqueues analysis. Returns immediately with `status: PROCESSING`. |
| `GET /file-process`        | Paginated list (`?page=&limit=`).                                           |
| `GET /file-process/:id`    | Single record.                                                              |
| `PATCH /file-process/:id`  | Stub — currently updates with an empty object (no-op).                      |
| `DELETE /file-process/:id` | Delete a record.                                                            |
| `POST /file-process/status`| Batch status lookup — body `{ fileProcessIds: number[] }`. Frontend polls this to know when analysis finished. |

### Service (`file-process.service.ts`)

`create()` is the important method:

1. Generate a `jobId` (UUID) and object key `uploads/<jobId>-<originalname>`.
2. Upload the file to Cloudflare **R2** via `R2Service`.
3. Insert a `FileProcess` row with `status: PROCESSING` and the returned `fileUrl`.
4. Add a `process-file` job to the BullMQ **`file-process`** queue carrying `{ fileUrl, id }`.
5. Return `{ id, queueJobId, fileUrl, status }` so the client can start polling.

The remaining methods (`findAll`, `findOne`, `update`, `remove`, `findManyByIds`) are
thin Prisma wrappers. `findManyByIds` backs the `/status` polling endpoint.

### Module wiring (`file-process.module.ts`)

Imports `PrismaModule`, `R2Module`, and registers the BullMQ queue:

```ts
BullModule.registerQueue({
  name: 'file-process',
  processors: [join(__dirname, 'processor.js')],
});
```

### The worker (`processor.ts`)  ← **active implementation**

This file is a standalone BullMQ `Worker` (it also connects Prisma via the `@prisma/adapter-pg`
adapter and reads `.env` directly). In production it runs as its own process/container
(`Dockerfile.worker`) connecting to Redis at `redis:6379` with `concurrency: 2`.

For each `process-file` job it:

1. **Detects file type** from the URL extension (`pdf` / `image` / `office` / `unknown`),
   stripping any `?…` signed-URL query string.
2. **Downloads** the file to a temp dir.
3. **Measures ink coverage** by *file type*:
   - **PDF** (`processPdf`): Ghostscript rasterizes every page to an 8-bit grayscale PNG
     (`-sDEVICE=pnggray -r150`), then `sharp` reads each page raw and counts pixels darker
     than `WHITE_THRESHOLD` (240). This produces a true **area coverage** fraction per page
     (`0.15` = 15 % of the page surface has ink).
   - **Image** (`processImage`): flattens transparency to white, converts to grayscale, and
     runs the same pixel-count area calculation as a single "page".
   - **Office** (`processOffice`): converts to PDF via headless LibreOffice, then reuses the
     PDF pipeline.
4. **Persists** the result: `inkCoveragePct` (one float per page), `totalPages`, and
   `status = DONE`. On any error it sets `status = FAILED` (best-effort) and rethrows.
5. Cleans up temp files in a `finally` block.

**Key design note (documented inline):** it deliberately does **not** use Ghostscript's
`inkcov` device. `inkcov` reports *average ink density* per CMYK channel, not the fraction
of the page that is inked. Since printing cost here is driven by inked **area**, the worker
rasterizes and counts pixels instead. Tunable constants:

- `RASTER_DPI = 150` — accuracy vs. speed of PDF rasterization.
- `WHITE_THRESHOLD = 240` — brightness (0–255) below which a pixel counts as "inked".

### `processor-inkcov.ts`  ← **legacy / alternative implementation**

This is the earlier approach the design note above refers to. It uses
`gs -sDEVICE=inkcov` to read CMYK ink density per page and converts it to a gray-coverage
value via `cmykToGrayCoverage()`. It is **not** the processor registered by the module
(`processor.js` is compiled from `processor.ts`); keep it only for reference/comparison.

---

## 2. `print-order` — pricing, payment, fulfilment

Once one or more files are `DONE`, the client creates a **PrintOrder**. An order bundles
several **Print** line items (each referencing one analyzed `FileProcess`) plus the chosen
options (copies, sides, color, page range, N-up).

### Controller (`print-order.controller.ts`)

| Method & path                        | Guard              | Description                                                        |
| ------------------------------------ | ------------------ | ------------------------------------------------------------------ |
| `POST /print-order`                  | `PublicAuthGuard`  | Create order — works for both logged-in (`userId`) and anonymous (`anonId`) users. Calculates cost and opens a payment session. |
| `GET /print-order`                   | —                  | Paginated list of all orders (admin-style).                        |
| `GET /print-order/my-prints`         | —                  | Orders for an anonymous user (`?anonId=`).                         |
| `GET /print-order/my-printer-orders` | `AuthGuard`        | Paid orders assigned to the printer connected to the current user. |
| `POST /print-order/update-status`    | `AuthGuard`        | Bulk-advance the fulfilment status of orders owned by the user's printer. |
| `GET /print-order/:id`               | —                  | Single order with prints + payments.                               |

### Service (`print-order.service.ts`)

**`create(dto)`** — the core method:

1. **Validate files.** Fetch all `FileProcess` rows named in `dto.prints`. Throw
   `NotFoundException` if any id is missing, `BadRequestException` if any is not yet `DONE`.
2. **Price each line.** For every print, call `calculateCostWithCoverages()` (see
   `lib/cost.ts`) using the file's `totalPages` and `inkCoveragePct`, plus the requested
   `copies`, `sides`, `printColor`, `printPages`, `pageRange`, `pagesPerSlide`. Accumulate
   `totalCost`.
3. **Persist atomically.** In a single Prisma `$transaction`, create the `PrintOrder`
   (`status: RECEIVED`) together with all its nested `Print` rows (each storing its rounded
   `cost`).
4. **Open payment.** Call `PaymentsService.createPaymentSession()` (aamarPay, one-time,
   BDT) for `totalCost`. Failure throws `BadRequestException`.
5. **Return** `{ orderId, paymentId, tranId, gateway_url }` so the frontend can redirect the
   user to the payment gateway.

> Note: customer email/phone/address are currently hard-coded placeholders in the payment
> payload — a known TODO if real customer contact info becomes available.

**Read methods:**
- `findAll(page, limit)` — all orders, includes prints + payments, newest first.
- `findOne(id)` — one order with prints + payments.
- `findByAnonId(anonId, page, limit)` — anonymous user's own orders.
- `findPrinterOrders(userId, page, limit)` — resolves the `Printer` connected to `userId`
  (via `connectedUserId`), then returns only orders for that printer **that have a SUCCESS
  payment**. Throws `NotFoundException` if the user has no connected printer.

**`updateStatuses(userId, updates)`** — bulk fulfilment update:
1. Resolve the caller's connected `Printer`.
2. Fetch the target orders and verify **all** belong to that printer, else `ForbiddenException`.
3. Apply all status changes in one `$transaction`.
4. Return `{ success, updatedCount }`.

### Module wiring (`print-order.module.ts`)

Imports `PrismaModule`, `AuthModule` (guards), `ConfigModule`, and `PaymentsModule`
(payment session creation).

---

## 3. `print` — placeholder module

`print.service.ts`, `print.controller.ts`, and the `Print` entity/DTOs here are the default
Nest CLI scaffold and return hard-coded strings. The `create`/`update` routes are commented
out; only `GET /print`, `GET /print/:id`, and `DELETE /print/:id` are wired, and none touch
the database. The **real** Print records are created and managed as nested rows inside
`print-order`. Treat this module as reserved space for future per-print operations.

---

## Pricing engine (`src/lib/cost.ts`)

`calculateCostWithCoverages()` converts a file's per-page ink coverage into a Taka price.

**Rate card** — Tk per printed side, keyed by `${printColor}_${sides}`, with three coverage
tiers:

| Key                  | tier 0 (0–10 %) | tier 1 (10–50 %) | tier 2 (50–100 %) |
| -------------------- | --------------- | ---------------- | ----------------- |
| `B_W_SINGLE_SIDED`   | 2.0             | 4.0              | 6.0               |
| `B_W_DOUBLE_SIDED`   | 1.5             | 3.5              | 5.5               |
| `COLOR_SINGLE_SIDED` | 3.0             | 5.0              | 8.0               |
| `COLOR_DOUBLE_SIDED` | 2.5             | 4.5              | 7.5               |

**Algorithm:**
1. **Select pages** — `ALL`, or parse `pageRange` (supports `1-3`, `5-`, `-4`, `7`,
   comma-separated, clamped to `totalPages`, de-duplicated).
2. **Group into physical sides** — chunk selected pages by `pagesPerSlide` (N-up), averaging
   the coverage of the pages placed on each physical side. Unknown coverage defaults to 100 %.
3. **Tier & sum** — map each physical side's average coverage to a tier and add the matching
   rate.
4. **Multiply by `copies`.**

The order service rounds the returned float to an integer Tk value per line item.

---

## Data model (Prisma)

Relevant models from `prisma/schema.prisma`:

- **`FileProcess`** — `jobId` (unique), `fileUrl`, `inkCoveragePct: Float[]`, `totalPages`,
  `status` (`PROCESSING | DONE | FAILED`), optional `anonId`, and a back-reference to one
  `Print`.
- **`PrintOrder`** — optional `userId` / `anonId`, required `printerId`, `name`,
  `status` (`RECEIVED | PRINTED | SENT`), and relations to `Print[]` and
  `PaymentTransaction[]`.
- **`Print`** — belongs to a `PrintOrder`, one-to-one with a `FileProcess`; stores the chosen
  options (`copies`, `sides`, `printColor`, `printPages`, `pageRange`, `pagesPerSlide`) and
  the computed integer `cost`.
- **`Printer`** — one-to-one with a `PrintingPoint`; may have a `connectedUser` (the operator
  who logs in to manage its orders).

### Enums

- `FileProcessStatus`: `PROCESSING`, `DONE`, `FAILED`
- `PrintOrderStatus`: `RECEIVED`, `PRINTED`, `SENT`
- `PrintSides`: `SINGLE_SIDED`, `DOUBLE_SIDED`
- `PrintColor`: `B_W`, `COLOR`
- `PrintPages`: `ALL`, `CUSTOM`

---

## External dependencies

| Dependency          | Used for                                                        |
| ------------------- | --------------------------------------------------------------- |
| Cloudflare **R2**   | Object storage for uploaded files (`R2Service`).                |
| **Redis** + BullMQ  | `file-process` job queue and the standalone worker.             |
| **Ghostscript**     | PDF rasterization (`pnggray`) / ink density (legacy `inkcov`).  |
| **LibreOffice**     | Headless Office → PDF conversion.                               |
| **sharp**           | Grayscale conversion and raw pixel counting.                    |
| **aamarPay**        | Payment gateway, via `PaymentsService`.                         |
| **Prisma** (pg)     | Postgres access, both in the API and directly in the worker.    |

## Known rough edges / TODOs

- `PrintOrderService.create` hard-codes placeholder customer email/phone/address for payment.
- `updateStatuses` casts `status` to `any` due to an enum-mismatch note between the DTO's
  `PrintOrderStatus` and the Prisma enum.
- `FileProcessController.update` (`PATCH /:id`) is a no-op stub.
- `processor-inkcov.ts` is dead/legacy code kept for reference.
- The `print` module is unimplemented scaffolding.
- Stray `console.log(paymentData)` remains in the order-creation path.

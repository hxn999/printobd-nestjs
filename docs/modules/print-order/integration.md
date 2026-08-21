# Print-order — integration with the rest of the system

What the module consumes, what it delivers, and what breaks if you change it.
Back to the [index](./README.md).

---

## 1. The dependency picture

```mermaid
flowchart LR
    subgraph IN["print-order consumes"]
        FP["FileProcess rows<br/>(file-process module)"]
        PRN["Printer rows<br/>(printer module)"]
        RC["PricingService.getActiveCard"]
        PAY["PaymentsService.createPaymentSession"]
        DI["DeviceIdentityService"]
        CA["CacheService"]
        OWN["@Owner() / request.user<br/>(auth + common)"]
    end

    PO((print-order))

    subgraph OUT["print-order delivers"]
        ORD["PrintOrder + Print rows"]
        PROG["PrintOrderProgress rows"]
        SER["OrderSerialService<br/>(exported separately)"]
        QUE["the shop queue payload"]
    end

    FP --> PO
    PRN --> PO
    RC --> PO
    PAY --> PO
    DI --> PO
    CA --> PO
    OWN --> PO

    PO --> ORD & PROG & QUE
    SER -.->|"imported by PaymentsModule,<br/>not by PrintOrderModule"| PAYM[PaymentsService]

    ORD --> PAYM
    ORD --> PS["PrintService (read-only)"]
    ORD --> FPS["FileProcessService.isPrinterForFile"]
    ORD --> FB["FeedbackService"]
    QUE --> GO["Go print client"]

    style SER fill:#1f6feb22,stroke:#1f6feb
```

The asymmetry worth noting: this module **consumes services** but **delivers
rows**. It exports no provider (`print-order.module.ts:27`). Everything
downstream reads `PrintOrder`/`Print` through its own Prisma client rather than
calling into `PrintOrderService`. If you find a module injecting
`PrintOrderService`, that is a bug — order creation, pricing and transition have
exactly one entry point each, and they are all controller routes.

---

## 2. What it consumes, precisely

| From | What | Contract that must hold |
|---|---|---|
| `file-process` | `FileProcess` rows: `id`, `userId`/`anonId`, `status`, `totalPages`, `inkCoveragePct` | Only `status: DONE` rows may join an order (`:284`). `totalPages` and `inkCoveragePct` are the priced inputs — the client never sends them |
| `printer` | `Printer.state`, `connectedUserId`, `storedPlainPages`, `minPlainPageThreshold`, `storedBannerPages`, `minBannerPageThreshold` | Read unscoped at `:202` (public catalogue). `state` must be `ONLINE` to accept an order |
| `printing/pricing` | `ResolvedRateCard` from `getActiveCard()` | Throws 503 rather than returning a default. Read once per order |
| `payments` | `createPaymentSession({owner, printOrderId, expectedAmount, …})`; the `ABANDONED_AFTER_MS` constant | `expectedAmount` is a cross-check, never the price |
| `devices` | `resolvePrinterIdentity(userId)`, `resolve(userId, deviceId)` | `deviceId` is a reported attribute, not a credential |
| `lib/cache` | `wrap` / `invalidate` on the `queue` namespace | Fail-open; see [caching.md](./caching.md) |
| `auth` + `common` | `PublicAuthGuard`, `AuthGuard`, `RequirePermissionGuard`, `@Owner()`, `OwnerContext` | Identity never from a body, query or param |

---

## 3. What depends on it

| Consumer | Reads / needs | Breaks if… |
|---|---|---|
| `PaymentsService` | `PrintOrder.status`, `platformFee`, `prints[].cost`, `userId`/`anonId`, `printerId` | `Print.cost` stops being the price of record, or the status enum changes |
| `OrderSerialService` (via payments) | `PrintOrder.printerId`, `serialNo` | the serial columns move |
| `PrintService` | `Print` rows, scoped **through** `printOrder` — it has no owner column of its own (`print.service.ts:13`) | the ownership columns move off `PrintOrder` |
| `FileProcessService.isPrinterForFile` | an order on the operator's printer with a `SUCCESS` payment | the paid-order clause is weakened anywhere |
| `FeedbackService` | `Feedback.printOrderId` | the order is hard-deleted for a paid order (today `cancel` only deletes `AWAITING_PAYMENT` ones) |
| The Go print client | the `my-printer-orders` payload shape: `prints[].totalPages`, `inkCoveragePct`, `progress`, `serialNo` | `totalPages` stops being flattened — chunked resumable printing dies and a job killed at page 90 reprints from page 1 |
| `access-control.spec.ts` | every route's classification | a route is added without classifying it |

**Blast radius:** the `my-printer-orders` payload is a wire contract with a
binary that ships on its own schedule. Removing or renaming a field there is not
a local edit — see [`docs/modules/devices/README.md`](../devices/README.md).

---

## 4. Change-impact quick reference

| If you change… | Also check |
|---|---|
| `PrintOrderStatus` (Prisma enum) | `STATUS_RANK` (`:68`), `reachableFrom` (`:85`), `dto/update-order-status.dto.ts:11`, `promoteOrder` (`payments.service.ts:627`), `findPrinterOrders` (`:894`), `print-order-lifecycle.md` |
| `STATUS_RANK` / `reachableFrom` | the paper-decrement branch (`:1068`) — it fires on `PRINTED`/`SENT` and assumes both are reachable |
| Anything in `src/lib/cost.ts` | `cost.spec.ts`, `pricing.service.spec.ts`, the paper check (`sheetsForPrint` shares helpers with pricing), and the `expectedAmount` cross-check |
| The `ResolvedRateCard` shape | `PricingService.resolve`, `cost.ts:25`, `prisma/seed.ts`, the `RATE_CARD` fixture in `print-order.service.spec.ts:30` |
| `platformFee` handling | it is **copied onto the order**, not read at charge time — `payments.service.ts:209` sums the persisted value |
| `plainSheetsRequired` / `bannerSheetsRequired` | `assertPaperAvailable` (`:476`), the decrement (`:1081`), the `@@index([printerId, status, paperDeductedAt])` (schema `:270`) |
| `BANNER_SHEETS` | it is frozen per order at creation, so a change affects only new orders — that is deliberate (schema `:231`) |
| The `my-printer-orders` payload | the Go client, `loadPrinterOrdersPage` (`:886`), the cached value's JSON round trip, `api-contract/README.md` |
| Ownership columns (`userId`/`anonId`) | `ownerFilter`/`ownershipToStamp`/`visibleFilter` here **and** the mirrors in `print.service.ts` and `FileProcessService`, plus `GuestClaimService` |
| `@Owner()` / `OwnerContext` | every printing controller at once — see [`docs/modules/auth/integration.md`](../auth/integration.md#4-what-downstream-services-rely-on) |
| Any queue-changing write | add an `invalidateQueue` call **after** the commit — [caching §3](./caching.md#3-invalidation-sites) |
| Adding a route | classify it in `src/access-control.spec.ts`; the suite fails until you do |
| `PrintOrderModule.imports` | do **not** add `OrderSerialModule` — [architecture §3](./architecture.md#3-the-cycle-this-wiring-avoids) |

---

## 5. Database ownership

| Table | Written by |
|---|---|
| `PrintOrder` — create, delete | `PrintOrderService.create` (`:563`), `.cancel` (`:782`) |
| `PrintOrder.status` | `PrintOrderService.updateStatuses` (`:1037`) **and** `PaymentsService.promoteOrder` (`:627`) — nowhere else |
| `PrintOrder.paperDeductedAt` | `PrintOrderService.updateStatuses` (`:1069`) only |
| `PrintOrder.serialDate/serialSeq/serialNo` | `OrderSerialService.assignSerial` (`:79`) only |
| `PrintOrder.userId`/`anonId` | `PrintOrderService.create` at placement; `GuestClaimService` at sign-in |
| `Print` | `PrintOrderService.create` only (cascades on order delete). `PrintService` is **read-only by design** (`print.controller.ts:17`) |
| `PrintOrderProgress` | `PrintOrderService.reportProgress` (`:1155`) only |
| `PrintOrderSerialCounter` | `OrderSerialService` (`:56`) only |
| `Printer.storedPlainPages`/`storedBannerPages` | decremented by `PrintOrderService.updateStatuses`; incremented by `PrinterService.addPaper`/`addBannerPaper`. **Both atomic; never a read-modify-write** |
| `PaymentTransaction` | `PaymentsService` only |

`PrintService` has no create/update/delete on purpose: a standalone
POST/PATCH/DELETE would let a caller alter or remove a line item — and therefore
the price — of an order that may already be paid. The generated stubs that used
to sit there returned placeholder strings and were **removed rather than
guarded**.

---

## 6. Cross-cutting middleware this module depends on

| Piece | File | Why it matters here |
|---|---|---|
| `cookieParser` | `main.ts` | `@Owner()` reads `req.cookies` |
| `GuestSessionMiddleware` | `common/guest-session.ts:50` | mounts `print-order`, so a guest gets an `anonId` on first contact |
| `doubleCsrfProtection` | `common/csrf.ts` | **No print-order route is exempt.** `POST`/`DELETE` here all need `x-csrf-token` |
| `AppThrottlerGuard` | `common/app-throttler.guard.ts` | the global 100/min per IP. This module declares no `@Throttle` of its own — note a whole shop behind one NAT shares the bucket, and the queue poll spends from it |
| `ValidationPipe` | `main.ts` | `whitelist` + `forbidNonWhitelisted`, so a stray `userId` in a create body is a **400**, not silently dropped. Relaxed for `:id/progress` only |
| `AllExceptionsFilter` | `common/all-exceptions.filter.ts` | normalizes to `{ statusCode, message, requestId }` |

---

Next: [caching.md](./caching.md) · [troubleshooting.md](./troubleshooting.md) ·
back to the [index](./README.md).

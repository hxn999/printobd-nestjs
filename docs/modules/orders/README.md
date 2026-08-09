# Orders module — `/api/print-order/*`, `/api/print/*`

Everything between "the customer's files are uploaded" and "the shop has been
told to print them". `src/printing/print-order/` and `src/printing/print/`.

> **The one rule.** An order is born **`AWAITING_PAYMENT`** and only
> `PaymentsService.validateAndFinalize` may move it to `RECEIVED` — after a
> server-to-server check with the gateway. Nothing in this module writes that
> transition, and nothing may start to. Orders used to be created `RECEIVED`,
> so a client that simply ignored `gateway_page_url` got a fulfillable order
> for free (`docs/hardening-plan.md` #5).

See also: [Payments module](../payments/README.md) ·
[Print order lifecycle](../print-order-lifecycle.md).

---

## Files

| File | Role |
|---|---|
| `print-order.controller.ts` | Six routes: create, admin list, my-prints, my-printer-orders, bulk status update, progress. |
| `print-order.service.ts` | Pricing, order creation, owner scoping, the forward-only status walk, progress upsert. |
| `order-serial.service.ts` | Mints the counter-facing `DD-XXX` number. Called **by payments**, not from here. |
| `order-serial.module.ts` | Exists so `PaymentsModule` can import the serial minter without a module cycle. |
| `dto/create-print-order.dto.ts` | Order + line items. Carries **no** `userId`/`anonId` and **no** amount. |
| `dto/update-order-status.dto.ts` | The statuses a shop may *set* — deliberately excludes `AWAITING_PAYMENT`. |
| `dto/report-progress.dto.ts` | snake_case telemetry from the Go print client. |
| `../print/print.service.ts` | Read-only view of line items. No create/update/delete, on purpose. |
| `../../lib/cost.ts` | The rate card and `calculateCostWithCoverages` — the only place a price is computed. |
| `../../lib/util/order-serial.ts` | Local-day (`Asia/Dhaka`) calendar arithmetic and `DD-XXX` formatting. |

## Data model

```mermaid
erDiagram
    User ||--o{ PrintOrder : "userId (nullable — guests)"
    Printer ||--o{ PrintOrder : printerId
    PrintOrder ||--|{ Print : "prints (cascade)"
    PrintOrder ||--o{ PaymentTransaction : "payments"
    PrintOrder ||--o| PrintOrderProgress : "progress (1:1)"
    Print ||--|| FileProcess : "fileProcessId @unique"
    Printer ||--o{ PrintOrderSerialCounter : "one row per printer per day"
    Device ||--o{ PrintOrderProgress : "who reported it"

    PrintOrder {
        int id PK
        int userId "null for a guest order"
        string anonId "null once claimed by an account"
        int printerId
        enum status "AWAITING_PAYMENT|RECEIVED|PRINTED|SENT"
        int platformFee "snapshotted at create"
        date serialDate "null until paid"
        int serialSeq "null until paid"
        string serialNo "DD-XXX, null until paid"
    }
    Print {
        int id PK
        int fileProcessId UK "one upload backs exactly one print, ever"
        int copies
        enum sides
        enum printColor
        enum printPages
        string pageRange
        int pagesPerSlide
        int cost "Tk, rounded, persisted — the price of record"
    }
    PrintOrderProgress {
        int printOrderId PK
        string state "free string from the Go client"
        string attentionReason "OUT_OF_PAPER, PAPER_JAM, …"
        int chunksDone
        int chunksTotal
        int sheetsDone
    }
```

Two facts about this shape carry most of the module's weight:

- **`Print.fileProcessId` is `@unique`.** One upload backs exactly one print,
  forever. Listing a file twice in an order, or in two orders, is a 400 with a
  readable reason — both cases are caught in `create()` before the transaction,
  because otherwise they surface as a Prisma `P2002` (a 500).
- **`Print.cost` is the price of record.** `PaymentsService` re-derives the
  charged amount by summing these rows plus `PrintOrder.platformFee`. No amount
  ever arrives over the wire (`docs/hardening-plan.md` #6).

## Ownership: three filters, one shape

Every read in this module (and in `PrintService`, and in `FileProcessService`)
uses the same three predicates. They are duplicated deliberately — they must
never drift, and the specs assert each one.

| Filter | Who it matches | Where |
|---|---|---|
| `ownerFilter` | `userId` if authenticated; else `{userId: null, anonId}` for a guest; no identity → `ForbiddenException` | own orders, `findMine` |
| `printerFilter` (inlined) | `printer.connectedUserId = me` **AND** `payments: {some: {status: SUCCESS}}` | shop-side reads |
| `visibleFilter` | `OR` of the two | `findOne` |

The guest clause is `userId: null` **and** `anonId` — never `anonId` alone. A
guest who learns another guest's `anonId` cannot reach rows that an account has
since claimed. Once `userId` is present, a presented `anonId` is ignored
entirely: widening there would only extend the reach of a stolen guest cookie.

`GuestClaimService` (`src/common/guest-claim.service.ts`) rewrites
`{userId: null, anonId}` → `{userId, anonId: null}` at sign-in, so an order
placed as a guest becomes visible after login instead of vanishing.

## `POST /print-order` — create

The whole request in order, with what each step refuses:

```mermaid
flowchart TD
    A["POST /print-order<br/>PublicAuthGuard + @Owner()"] --> B{owner has<br/>userId or anonId?}
    B -- no --> B1["403 Sign in to place an order"]
    B -- yes --> C{printer exists?}
    C -- no --> C1["404 Printer not found"]
    C -- yes --> D{"printer.connectedUserId<br/>is not null?"}
    D -- no --> D1["400 not currently accepting orders<br/>(nobody could ever see the job)"]
    D -- yes --> E{"fileProcessIds<br/>all distinct?"}
    E -- no --> E1["400 file may appear only once"]
    E -- yes --> F{"all files found<br/><b>and owned by caller</b>?"}
    F -- no --> F1["404 FileProcess not found<br/>(same message either way)"]
    F -- yes --> G{"every file status = DONE?"}
    G -- no --> G1["400 file is still processing"]
    G -- yes --> H{"none already backs<br/>a Print?"}
    H -- no --> H1["400 already part of an order"]
    H -- yes --> I["price each line:<br/>calculateCostWithCoverages()"]
    I --> J["tx: create PrintOrder<br/><b>status = AWAITING_PAYMENT</b><br/>+ all Prints with rounded cost"]
    J --> K["PaymentsService.createPaymentSession<br/>expectedAmount = sum(cost) + PLATFORM_FEE"]
    K -- throws --> K1["400 Failed to initiate payment session<br/><b>order row survives</b>, unfulfillable"]
    K -- ok --> L["201 {orderId, paymentId, tranId, gateway_url}"]

    style J fill:#1f6feb22,stroke:#1f6feb
    style K fill:#1f6feb22,stroke:#1f6feb
```

Two decisions worth knowing before you change this:

- **The order survives a failed payment session.** It is `AWAITING_PAYMENT`,
  which is unfulfillable by construction and invisible to every printer path,
  so leaving it costs nothing and keeps the record of what the customer tried to
  buy. Deleting it would be a compensating write on the failure path of a write
  we did not make — the kind of cleanup that goes wrong under concurrency. The
  client retries by creating a new order.
- **`expectedAmount` is a cross-check, not the price.** `PaymentsService`
  recomputes from the persisted rows; a disagreement means the two pricing paths
  have drifted, and the session is refused rather than either number trusted.
  This is also why `create()` sums the *rounded* per-print costs — summing the
  unrounded values would drift by a fraction of a Tk and trip the check.

### Pricing

`calculateCostWithCoverages` in `src/lib/cost.ts`. Its output *is* the money
charged, so it has no "give up and return 0" path — every unpriceable input is
a `BadRequestException`.

```mermaid
flowchart TD
    S["totalPages, copies, sides, printColor,<br/>printPages, pagesPerSlide, pageRange, coverages"] --> V["validate: positive ints;<br/>pagesPerSlide ≤ 16"]
    V --> R{"RATE_CARD[printColor_sides]<br/>exists?"}
    R -- no --> RX["400 Unsupported print options<br/>(the old '?? 0' printed for free)"]
    R -- yes --> P{printPages}
    P -- ALL --> PA["all page indices"]
    P -- CUSTOM --> PC["parsePageRange()<br/>every token well-formed AND<br/>selects ≥1 existing page"]
    PA --> N["normaliseCoverages():<br/>0–1 fraction → 0–100%<br/>anything unusable → 100% (dearest tier)"]
    PC --> N
    N --> G["group into slides of pagesPerSlide,<br/>average the coverage per physical side"]
    G --> T["tier: ≤10% → 0, ≤50% → 1, else 2<br/>B_W 2 Tk/side · COLOR 3 Tk/side"]
    T --> O["× copies → Print.cost (rounded)"]
    O --> F["order total = Σ cost + PLATFORM_FEE (1 Tk)"]
```

Unknown coverage defaults to **100%** — the most expensive tier. Defaulting the
other way made a corrupt coverage array the cheapest possible input.

## The status walk — `POST /print-order/update-status`

Bulk, all-or-nothing, and forward-only. `STATUS_RANK` is
`AWAITING_PAYMENT 0 < RECEIVED 1 < PRINTED 2 < SENT 3`.

```mermaid
stateDiagram-v2
    direction LR
    [*] --> AWAITING_PAYMENT : PrintOrderService.create
    AWAITING_PAYMENT --> RECEIVED : <b>PaymentsService only</b><br/>verified SUCCESS → + serialNo minted
    RECEIVED --> PRINTED : shop, update-status
    PRINTED --> SENT : shop, update-status
    SENT --> [*] : handed to the customer

    RECEIVED --> RECEIVED : same rank — retried batch is idempotent
    PRINTED --> PRINTED : ''
    SENT --> SENT : ''

    note right of AWAITING_PAYMENT
      Not a valid *target*: the DTO enum
      has no such member, and updateStatuses
      refuses these orders outright.
    end note
    note right of SENT
      No path back. Re-opening a fulfilled
      job would put it back in the queue.
    end note
```

Four checks run before anything is written, each rejecting the **whole batch**:

1. **No duplicate ids.** Two updates for one order run in array order inside a
   transaction, so the outcome would be "whichever happened to be last".
2. **All orders exist**, and all belong to the caller's printer
   (`Printer.connectedUserId` from the JWT) → otherwise 403.
3. **No order is `AWAITING_PAYMENT`.** The DTO enum blocks it as a target; this
   blocks it as a *source*, so an unpaid order cannot be laundered to `SENT`.
4. **No backwards move.** Equal ranks pass, so a retried batch is idempotent
   rather than a 400.

## Progress is a second, independent axis

`POST /print-order/:id/progress` writes `PrintOrderProgress`, **never**
`PrintOrder.status`. The two are deliberately not merged:

| | `PrintOrder.status` | `PrintOrderProgress.state` |
|---|---|---|
| What it encodes | payment gating + fulfilment | a machine's live opinion of a job |
| Direction | forward-only | both ways (`PRINTING → NEEDS_ATTENTION → PRINTING`) |
| Type | Postgres enum | free `String` — vocabulary lives in the Go client |
| Written by | payments (once) + the shop | the device, continuously |
| Lifetime | permanent | meaningless once the order is done |

A `PRINTING` member on the enum would be a status an unpaid order could be
walked into; and folding them together would mean an out-of-paper report could
not be un-reported. `attentionReason` is cleared — not left stale — whenever the
client reports a state without one, because recovery is reported as the
*absence* of a reason.

Identity comes from `DeviceIdentityService.resolve(userId, dto.device_id)`: the
tenant is the JWT's printer, and `device_id` only narrows *within* it. See
[the devices module](../devices/README.md#the-one-rule-in-full).

## The serial number

`OrderSerialService.assignSerial` mints `DD-XXX` — day-of-month, then a counter
starting at 100 that resets daily per printer. It is called from
`PaymentsService` at the moment of verified success, so **abandoned checkouts
never consume a number**.

- One `INSERT … ON CONFLICT DO UPDATE … RETURNING` bumps the counter. Prisma's
  `upsert` would split it into a read and a write, and two payments settling in
  the same instant would hand out the same number.
- The order-side write is `updateMany({where: {id, serialNo: null}})`, so a
  concurrent settlement that already numbered the order keeps its number.
- The day boundary is **local (`Asia/Dhaka`)**, not UTC. Containers run UTC, and
  a UTC day would roll the counter at 6 AM local and stamp evening orders with
  yesterday's date.
- Minting failure is logged, **not fatal**. The money has already moved;
  reporting the payment as failed because a counter row misbehaved would be far
  worse than a serial backfilled by hand.
- Seq is not fixed-width: a printer past 999 in one day grows to `12-1000`
  rather than wrapping onto a number someone already holds. Do not assume three
  digits when displaying these.

## Routes

| Route | Guard | Scope |
|---|---|---|
| `POST /print-order` | `PublicAuthGuard` | user **or** guest cookie; owner from `@Owner()` |
| `GET /print-order` | `AuthGuard` + `PRINT_ORDER_READ` | **cross-tenant, administrative** |
| `GET /print-order/my-prints` | `PublicAuthGuard` | `ownerFilter` |
| `GET /print-order/my-printer-orders` | `AuthGuard` | caller's printer, **paid orders only** |
| `POST /print-order/update-status` | `AuthGuard` | caller's printer |
| `POST /print-order/:id/progress` | `AuthGuard` | caller's printer; relaxed validation for the Go client |
| `GET /print-order/:id` | `PublicAuthGuard` | `visibleFilter` |
| `GET /print` | `AuthGuard` + `PRINT_READ` | **cross-tenant, administrative** |
| `GET /print/mine`, `GET /print/:id` | `PublicAuthGuard` | owner / visible |

`my-printer-orders` applies **two independent** conditions —
`status != AWAITING_PAYMENT` **and** `payments: {some: {status: SUCCESS}}`.
Both must fail before an unpaid job reaches a shop. The redundancy is the point.

## Invariants to preserve

- Nothing here writes `AWAITING_PAYMENT → RECEIVED`.
- No `userId`/`anonId` in any DTO; identity is `@Owner()` only
  (`print-order.service.spec.ts` asserts their absence).
- No amount or currency in any DTO reaching this module or payments.
- Never `include` a `fileProcess` — `select` the fields you need. An `include`
  carries `fileKey`/`fileUrl` out of the API, and an object key must never leave
  it. Reading bytes is `GET /file-process/:id/download-url`, which authorises
  (owner, **or** the operator of a paid order's printer) before it signs.
- Every list route clamps `limit` to `MAX_PAGE_SIZE = 100`.
- A foreign id is a **404, never a 403** — a distinct refusal confirms the row
  exists.

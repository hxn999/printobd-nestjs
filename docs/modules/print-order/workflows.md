# Print-order — workflows

Every flow this module runs, end to end. Back to the [index](./README.md).

Wire-level request/response shapes are in
[api-contract/README.md](./api-contract/README.md); this page is what happens
*inside*. The rules these flows uphold are in
[domain-rules.md](./domain-rules.md).

---

## 1. Order creation

`POST /api/print-order` → `print-order.controller.ts:47` →
`print-order.service.ts:192`.

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant Ctrl as PrintOrderController
    participant S as PrintOrderService
    participant DB as Prisma
    participant PRC as PricingService
    participant PAY as PaymentsService
    participant AP as aamarPay

    C->>Ctrl: POST /api/print-order {printerId, name, prints[]}<br/>x-csrf-token, cookie: accessToken | anonId
    Ctrl->>S: create(dto, @Owner())
    S->>S: ownershipToStamp(owner) — 403 if neither id
    S->>DB: printer.findUnique(dto.printerId) — UNSCOPED
    alt printer missing
        S-->>C: 404 "Printer N not found"
    else state !== ONLINE
        S-->>C: 400 DRAINING or OFFLINE message
    else connectedUserId === null
        S-->>C: 400 "not currently accepting orders"
    end
    S->>S: dedupe fileProcessIds — 400 if a file repeats
    S->>DB: fileProcess.findMany({id in …, OWNER-SCOPED})
    alt any missing or foreign
        S-->>C: 404 "FileProcess records not found: …"
    end
    S->>S: every file status === DONE? else 400
    S->>DB: print.findMany({fileProcessId in …})
    alt any already backs a print
        S-->>C: 400 "already part of an order"
    end
    S->>PRC: getActiveCard() — ONCE per order
    S->>S: calculateCostWithCoverages per line → Print.cost
    S->>S: assertPaperAvailable(printer, dto, totalPages)
    S->>DB: $transaction: PrintOrder(AWAITING_PAYMENT) + Print[]
    S->>PAY: createPaymentSession({owner, orderId, expectedAmount, customerInfo})
    PAY->>DB: resolveOrderAmount — reprices from persisted rows
    PAY->>AP: createSession
    AP-->>PAY: gateway_page_url
    S-->>C: 201 {orderId, paymentId, tranId, gateway_url}
```

### Why the printer lookup is first, and unscoped

Printers are a public catalogue, so the lookup is deliberately unscoped. But it
is *validated here* rather than left to the foreign key: an unknown `printerId`
used to surface as a Prisma `P2003` out of the transaction below — a **500 on
attacker-chosen input**, and only *after* the file lookup and pricing had already
run (`:200`).

### Why the state check precedes the operator check

`printer.state !== 'ONLINE'` is evaluated before `connectedUserId === null`
(`:223` vs `:239`). A shop that has deliberately closed should be told it is
closed, rather than being reported as having no operator (incidental) or as low
on paper (true, but not the reason) — and the check costs nothing.

`DRAINING` and `OFFLINE` get different messages: one is self-resolving and the
other is not. See [`docs/error-catalog.md`](../../error-catalog.md) §4 for the
client-side guidance on each.

`connectedUserId === null` is refused because **nobody could ever see the
order**: `findPrinterOrders` and `updateStatuses` both key off
`connectedUserId`, so accepting it would take the customer's money for a job
that cannot be fulfilled or even cancelled by a shop. There is no `isActive`
column on `Printer`; this is what "inactive printer" means in the current schema
(`:234`).

### The two `@unique` pre-checks

`Print.fileProcessId` is `@unique` (schema `:289`) — one upload backs exactly one
print, ever. That constraint is violated in two different ways, and both are
caught before the transaction so they are 400s rather than a `P2002` 500:

| Check | Line | Catches |
|---|---|---|
| `fileProcessIds.length !== dto.prints.length` | `:251` | the same file twice **within** this order |
| `alreadyPrinted.length > 0` | `:292` | a file that already backs a print on **another** order |

The second is a read and the transaction is a write, so two concurrent orders
naming the same file both pass it and one lands on the constraint anyway. That
is why `createOrderRows` (`:525`) still catches `P2002` and reports
`"One of these files was added to another order at the same moment. Refresh and
try again."` **The pre-check stays** — it names every offending file, which the
constraint cannot (`:352`).

### The file lookup is owner-scoped and its 404 is deliberate

`:261` filters on the caller's own identity. Unscoped, this took another user's
`fileProcessId` happily — and the resulting order carried their page count, their
price and a printer-side path to their document. The message names the missing
ids but says nothing about whose they are: a distinct 403 would confirm the id
exists (`:274`).

### What happens when the payment session fails

The order row **survives** (`:388`). It is in `AWAITING_PAYMENT`, which is
unfulfillable by construction and invisible to every printer path, so leaving it
costs nothing and keeps the record of what the customer tried to buy. Deleting it
would be a compensating write on the failure path of a write we did not make —
the sort of cleanup that goes wrong under concurrency.
`DELETE /print-order/:id` is how the customer walks away from it — see
[§8](#8-cancellation).

The status code splits by cause (`:404`):

| Thrown | Response | Meaning to the client |
|---|---|---|
| `BadRequestException` (ours: amount drift, no line items, not awaiting payment) | rethrown as-is, 400 | fix this and resubmit |
| anything else (gateway down, timeout) | `503 "The payment gateway is not reachable right now. Your order was saved; please retry payment."` | retry in a minute |

A flat 400 said "your request was bad" for every cause including aamarPay being
down, so a client could not tell those two apart.

---

## 2. Pricing

`src/lib/cost.ts:218`, orchestrated at `print-order.service.ts:309`–`:340`.

```mermaid
flowchart TD
    RC["PricingService.getActiveCard()<br/>ONCE per order — pricing.service.ts:104"] --> L{"for each line item"}
    L --> V["assertPositiveInt: totalPages, copies, pagesPerSlide<br/>pagesPerSlide ≤ MAX_PAGES_PER_SLIDE (16)"]
    V --> K{"rateCard.rates[printColor_sides]<br/>exists?"}
    K -- no --> KX["400 Unsupported print options<br/>(the old '?? 0' printed for free)"]
    K -- yes --> D{"duplex?"}
    D -- yes --> DS{"SINGLE_SIDED row<br/>also present?"}
    DS -- no --> DSX["400 — needed to price the<br/>last side of an odd duplex job"]
    DS -- yes --> P
    D -- no --> P{"printPages"}
    P -- ALL --> PA["all page indices"]
    P -- CUSTOM --> PC["parsePageRange()<br/>every token well-formed AND<br/>selects ≥ 1 existing page"]
    PA --> N["normaliseCoverages():<br/>0–1 fraction → 0–100%<br/>anything unusable → 100% (dearest tier)"]
    PC --> N
    N --> G["group into slides of pagesPerSlide<br/>→ physical sides, averaged coverage"]
    G --> T["tier per side: ≤ tier0MaxPct → 0,<br/>≤ tier1MaxPct → 1, else 2"]
    T --> O["odd last side of a duplex job<br/>bills from the SINGLE_SIDED row"]
    O --> X["× copies → Math.round → Print.cost"]
    X --> SUM["Σ rounded costs + rateCard.platformFee"]
```

**The card is read once, outside the loop** (`:309`). Prices are editable at
runtime, so fetching per line item would let a card activated mid-request price
half an order at the old rates and half at the new — and the order carries a
single `rateCardId` that would explain neither.

**The total sums the *rounded* per-print costs** (`:335`). Those are the values
that get persisted, and `PaymentsService` prices the order off the persisted
rows. Summing the unrounded costs would drift from the charged amount by a
fraction of a Tk per print and trip the cross-check in §3.

**There is no "give up and return 0" path** anywhere in `cost.ts`. Its output
*is* the money charged, so every unpriceable input is a `BadRequestException`.
The historical bugs this closed:

| Old behaviour | Now |
|---|---|
| `RATE_CARD[key] ?? 0` on an unknown colour/sides combination | 400 (`cost.ts:255`) |
| Unknown/corrupt coverage → `Math.round(null * 100)` = tier 0, the cheapest | unknown → 100%, the dearest tier (`cost.ts:199`) |
| A page range selecting no existing page priced at 0 Tk | 400 (`cost.ts:142`) |
| Unbounded `pagesPerSlide` — it divides the per-side charge | `@Max(16)` on the DTO **and** `assertPositiveInt` + ceiling in `cost.ts` |

If no card is active at all, `getActiveCard` throws
`503 "Pricing is not configured right now. Please try again shortly."`
(`pricing.service.ts:114`) and **no order is taken**. Refusing an order is
recoverable; charging the wrong amount is not.

### The cross-check with payments

`create` passes `expectedAmount: totalWithFee` (`:379`). `PaymentsService`
does **not** use it as the price — it recomputes from the persisted `Print.cost`
rows plus `PrintOrder.platformFee` (`payments.service.ts:169`) and refuses if the
two disagree by even 1 Tk:

```
Amount drift on order #N: caller computed X, order totals Y
→ 400 "Payment amount does not match the order"
```

A disagreement means the two pricing paths have drifted, and the safe response is
to refuse rather than to pick one.

---

## 3. Payment promotion to RECEIVED

`payments.service.ts:618`. **Not in this module** — documented here because it is
the transition every other rule in this module is built around.

```mermaid
sequenceDiagram
    autonumber
    participant AP as aamarPay
    participant PS as PaymentsService
    participant DB as Prisma
    participant OSS as OrderSerialService
    participant CA as CacheService

    AP->>PS: POST /payments/success | /ipn (untrusted body)
    PS->>AP: searchTransaction(tranId) — server to server
    AP-->>PS: pay_status, amount
    PS->>PS: amount within tolerance? tranId matches?
    PS->>DB: payment → SUCCESS
    PS->>PS: promoteOrder(printOrderId)
    PS->>DB: updateMany({id, status: 'AWAITING_PAYMENT'} → RECEIVED)
    alt count > 0
        PS->>DB: findUnique(order) → printerId
        PS->>CA: invalidate('queue', printerId)
    else count === 0 (replay, or already PRINTED)
        Note over PS: nothing written, no cache churn
    end
    PS->>OSS: assignSerial(printOrderId)
    OSS->>DB: INSERT … ON CONFLICT DO UPDATE RETURNING lastSeq
    OSS->>DB: updateMany({id, serialNo: null} → serialNo)
```

Three properties to preserve:

- **`updateMany` with an explicit `status: 'AWAITING_PAYMENT'` guard, not
  `update`.** A replayed callback for an order the shop has already moved to
  `PRINTED` must not reset it to `RECEIVED` and put a finished job back in the
  queue. `updateStatuses` refuses backwards moves for exactly that reason, and
  this path must not be the way around it (`payments.service.ts:622`).
- **The cache bump is guarded on `count > 0`** (`:645`), for the same reason: a
  replayed callback changed nothing and must not churn that shop's cache. The
  extra `findUnique` to get `printerId` is deliberate — `updateMany` returns no
  rows, but promotion happens once in an order's life and buys back a cached read
  on a loop that polls every ten seconds.
- **Nothing in here is fatal** (`:614`). The money has already moved; reporting a
  payment as failed because a counter row misbehaved would be far worse than an
  order that needs a serial backfilled by hand. Both the promotion and the mint
  are individually try/caught.

---

## 4. The shop queue poll

`GET /api/print-order/my-printer-orders` → `print-order.service.ts:828`. The Go
print client runs this roughly every 10 seconds per shop, which makes it the
highest-volume read in the app.

```mermaid
sequenceDiagram
    autonumber
    participant SH as Print client (Go)
    participant S as PrintOrderService
    participant DI as DeviceIdentityService
    participant CA as CacheService (Redis db 1)
    participant DB as Prisma

    SH->>S: GET /my-printer-orders?page&limit (cookie session)
    S->>DI: resolvePrinterIdentity(userId)
    DI->>CA: wrap(printer/byUser:N, 60s)
    alt no printer for this user
        DI-->>SH: 404 "No printer connected to this user"
    end
    alt printer.state === OFFLINE
        S-->>SH: 200 {data: [], meta:{total:0}} — NOT cached
    end
    S->>S: clampPaging(page, limit) → safePage, safeLimit
    S->>CA: wrap(queue[printerId]/p{safePage}:l{safeLimit}, 10s)
    alt miss
        CA->>DB: status RECEIVED AND payments.some(SUCCESS)
        DB-->>CA: orders + prints + fileProcess{totalPages, inkCoveragePct} + payments + progress
        CA->>CA: flatten fileProcess onto each print, store
    end
    CA-->>SH: 200 page
```

**The filter is `status: 'RECEIVED'`, not `{ not: 'AWAITING_PAYMENT' }`**
(`:894`). The latter also matched `PRINTED` and `SENT`, so every poll handed the
client work it had already done. `RECEIVED` is the only status that means "paid
for, not yet printed".

**`payments: { some: { status: 'SUCCESS' } }` is checked as well**, redundantly
with the status. Both must fail before an unpaid job reaches a shop; the
redundancy is the point. The same clause appears in `PrintService.printerFilter`
(`print.service.ts:73`), `PrintOrderService.visibleFilter` (`:170`),
`reportProgress` (`:1134`) and `FileProcessService.isPrinterForFile` — four
copies that must never drift, each with a comment pointing at the others.

**`select`, not `include`, on `fileProcess`** (`:910`). An `include` would carry
`fileKey`/`fileUrl` out to the caller, and an R2 object key must never leave this
API. Only `totalPages` and `inkCoveragePct` cross the boundary, and they are
flattened onto the print (`:935`): `totalPages` is what lets the client split a
document into resumable page-range chunks — without it, it submits the whole file
and a job killed at page 90 of 100 reprints from page 1.

`progress` is embedded in the payload (`:924`) because the **shop** is who acts
on a paper jam. Until it was there, `NEEDS_ATTENTION` and its `attentionReason`
reached the database and no human ever saw them.

Everything about the cache — keys, TTL, the OFFLINE bypass — is
[caching.md](./caching.md).

---

## 5. Status transitions

`POST /api/print-order/update-status` → `print-order.service.ts:954`. Bulk,
all-or-nothing, forward-only.

```mermaid
flowchart TD
    A["POST /update-status<br/>AuthGuard, req.user.id"] --> B["resolvePrinterIdentity(userId)<br/>404 if the user operates no printer"]
    B --> C{"any order id<br/>repeated?"}
    C -- yes --> C1["400 Each order may appear only once in a batch"]
    C -- no --> D{"all ids exist?"}
    D -- no --> D1["404 Some orders not found"]
    D -- yes --> E{"all belong to<br/>this printer?"}
    E -- no --> E1["403 You do not have permission to update orders: …"]
    E -- yes --> F{"any still<br/>AWAITING_PAYMENT?"}
    F -- yes --> F1["403 Orders are awaiting payment and cannot be updated: …"]
    F -- no --> G{"any backwards<br/>in STATUS_RANK?"}
    G -- yes --> G1["400 Orders cannot move backwards: N (SENT → RECEIVED)"]
    G -- no --> H["$transaction, per order in array order"]
    H --> I["updateMany where id + printerId<br/>+ status IN reachableFrom(target)"]
    I -- count === 0 --> I1["400 Order N changed while this batch<br/>was being applied — WHOLE BATCH ROLLS BACK"]
    I -- count === 1 --> J{"target is<br/>PRINTED or SENT?"}
    J -- yes --> K["paper decrement — see §6"]
    J -- no --> L
    K --> L["next order"]
    L --> M["commit"]
    M --> N["invalidateQueue(printerId)<br/>AFTER the commit"]

    style I fill:#1f6feb22,stroke:#1f6feb
    style N fill:#23863622,stroke:#238636
```

### The guard travels with the write

The four checks above run against a **snapshot**, and the writes used to go out
unconditionally — so two overlapping batches could still walk an order backwards,
which is the one thing the rank check exists to prevent. The guard is now part of
each write (`:1037`):

```ts
where: { id: u.id, printerId: printer.id,
         status: { in: reachableFrom(u.status) } }
```

`reachableFrom(target)` (`:85`) returns every status at or below the target's
rank **excluding rank 0**, so `AWAITING_PAYMENT` can never be a legal source
here either. An unrecognised target yields `ceiling = 0` and therefore an empty
list, so the write refuses rather than guessing.

A row that moved under us matches nothing, `count === 0`, and the exception rolls
the **whole batch** back. The transaction is interactive, not
`$transaction([...])` — the array form has already committed by the time you
could inspect the counts (`:1033`).

### Equal ranks are allowed

`reachableFrom` uses `rank <= ceiling`, so re-sending a status an order already
has is a success, not a 400. The print client does re-send. This idempotency is
also exactly why the paper decrement cannot key off the transition — see §6.

### Nothing here is gated on `Printer.state`

An operator must be able to mark work done on a closed or broken machine —
including work printed by hand — or a retired printer's stock stays wrong
forever. `updateStatuses` never reads `state`, and the spec
`'still deducts on an OFFLINE printer'` pins that.

---

## 6. Paper decrement

Inside the same transaction as the status write, `print-order.service.ts:1068`.

```mermaid
sequenceDiagram
    autonumber
    participant S as updateStatuses (in tx)
    participant DB as Prisma

    Note over S: status write already succeeded (count === 1)
    alt target is PRINTED or SENT
        S->>DB: updateMany({id, paperDeductedAt: null}, {paperDeductedAt: now})
        alt claimed.count === 1 (first time ever)
            S->>DB: printer.update({<br/>storedPlainPages: {decrement: plainSheetsRequired},<br/>storedBannerPages: {decrement: bannerSheetsRequired}})
        else claimed.count === 0 (already deducted)
            Note over S: nothing — exactly-once holds
        end
    end
```

Four decisions, each recorded in the source:

- **`SENT` as well as `PRINTED`.** `reachableFrom('SENT')` lets a shop move
  `RECEIVED` straight to `SENT`, skipping `PRINTED` entirely, and that order
  consumed paper just the same.
- **The guard is `paperDeductedAt: null`, not the status transition.** The
  transition is deliberately idempotent, so keying the decrement off it would
  subtract the sheets again every time the print client re-sends a status it
  already sent — and it does re-send. Conditioning on the timestamp makes the
  write exactly-once no matter how many times this runs: the first update claims
  the row, every later one matches nothing.
- **`decrement`, not a read-modify-write.** A refill landing at the same moment
  (`PrinterService.addPaper`, `printer.service.ts:149`, also an atomic
  `increment`) must add to whatever this leaves behind.
- **Both pools move together** — one order, one exactly-once claim. There is no
  state in which the plain pool was debited and the banner pool was not.

Because it is inside the transaction, a batch that rolls back deducts nothing.

The counts being subtracted are `plainSheetsRequired` / `bannerSheetsRequired`,
**frozen onto the order at creation** (`:585`). The check that accepted the order
and the deduction that pays for it must be the same numbers — see
[domain-rules §4](./domain-rules.md#4-paper-accounting).

---

## 7. Device progress reports

`POST /api/print-order/:id/progress` → `print-order.service.ts:1116`.
Returns `204 No Content`.

```mermaid
sequenceDiagram
    autonumber
    participant SH as Print client (Go)
    participant S as PrintOrderService
    participant DI as DeviceIdentityService
    participant DB as Prisma
    participant CA as CacheService

    SH->>S: POST /:id/progress {device_id, status, attention_reason?, chunks_*, sheets_done}
    S->>DI: resolve(userId, dto.device_id) → Device row (upsert on first contact)
    S->>DB: findFirst order WHERE id AND printerId = device.printerId<br/>AND status != AWAITING_PAYMENT AND payments.some(SUCCESS)
    alt no match
        S-->>SH: 404 "Order N not found"
    end
    S->>DB: printOrderProgress.upsert({printOrderId}, data)
    S->>CA: invalidateQueue(device.printerId)
    S-->>SH: 204
```

**This never writes `PrintOrder.status`.** That column is the payment/fulfilment
lifecycle and is forward-only; this is a machine's opinion about a job in flight,
which moves in both directions (`PRINTING → NEEDS_ATTENTION → PRINTING`) and is
meaningless once the order is done. Folding them together would mean an
out-of-paper report could not be un-reported (`:1101`).

**`attentionReason` is cleared, not left stale**, when a state arrives without
one (`:1149`): recovering from a paper jam is reported as the *absence* of a
reason, so preserving the old one would leave every recovered printer looking
jammed forever.

**The paid-order clause is on the lookup** (`:1127`). A device could previously
report progress against an `AWAITING_PAYMENT` order on its own printer — harmless
while nothing read the table, but now that `findOne` returns `progress` it would
be a way to learn which unpaid orders exist on a printer. A mismatch is 404, not
403, so this cannot be used to probe which order ids exist.

**`device_id` is not a credential.** The tenant comes from the verified JWT; the
reported id only narrows *within* the printer the caller has already proven they
are (`device-identity.service.ts:21`). The worst a forged one can do is file
progress under a sibling machine of the same shop.

**The cache bump** matters here specifically because `progress` is embedded in
the cached queue page — without it a `NEEDS_ATTENTION` report, the jam the shop
is supposed to walk over and clear, would sit invisible behind a stale page. The
cost is discussed in [caching §3](./caching.md#3-invalidation-sites).

The controller relaxes `forbidNonWhitelisted` for this route only
(`print-order.controller.ts:105`): the caller is a Go binary on an unattended
machine that ships on its own schedule, and a newer client adding a field must
not start getting 400s from an older backend.

---

## 8. Cancellation

`DELETE /api/print-order/:id` → `print-order.service.ts:727`.

```mermaid
flowchart TD
    A["DELETE /:id<br/>PublicAuthGuard + @Owner()"] --> B["$transaction"]
    B --> L["SELECT id FROM PrintOrder WHERE id = ? FOR UPDATE"]
    L --> C["findFirst {id, ...ownerFilter(owner)}"]
    C -- none --> C1["404 PrintOrder N not found"]
    C --> D{"status ===<br/>AWAITING_PAYMENT?"}
    D -- no --> D1["400 has already been paid for and cannot be cancelled"]
    D -- yes --> E{"any payment<br/>SUCCESS?"}
    E -- yes --> E1["400 has a completed payment and cannot be cancelled"]
    E -- no --> F{"any PENDING younger than<br/>ABANDONED_AFTER_MS (45 min)?"}
    F -- yes --> F1["400 has a payment session that is still open"]
    F -- no --> G["delete order — Print rows cascade"]
    G --> H["200 {success, releasedFileProcessIds}"]
```

### Why this route exists at all

A failed or abandoned checkout used to be a dead end. The order row survives a
failed payment session on purpose, `Print.fileProcessId` is `@unique` so a file
backs exactly one print ever, and there was no route to remove either — so the
customer's uploads were locked to an order they could not reach, and starting
over meant re-uploading and burning the 50/day quota. `Print` cascades from
`PrintOrder`, so deleting the order is what frees them (`:701`).

`releasedFileProcessIds` in the response is the client's cue to re-offer those
uploads rather than prompt for a fresh one.

### Why each refusal is separate

- **`SUCCESS` payment** — the money moved, and there is **no refund path in this
  codebase** (`PaymentStatus.REFUNDED` has no writer). The order is owed to the
  customer, not theirs to delete.
- **A `PENDING` session younger than `ABANDONED_AFTER_MS`** — still payable at
  the gateway. `PaymentTransaction.printOrder` is `onDelete: SetNull`, so
  deleting underneath one would leave a transaction that can still settle
  `SUCCESS` with nothing to promote: money taken for an order that no longer
  exists. Past that deadline the session is dead by the same definition
  `PaymentsService` uses to cancel it.
- **The row lock** (`:733`) pairs with the one in `createPaymentSession`
  (`payments.service.ts:307`), so a cancel and an init for the same order
  serialise rather than interleaving.

### Why there is no queue-cache bump here

Only an `AWAITING_PAYMENT` order can be cancelled, while the shop queue is
`RECEIVED` + a `SUCCESS` payment. A cancellable order was never in that list, so
there is nothing cached to retire (`:749`).

> If this ever loosens to allow cancelling a paid order, **that changes**: add
> `printerId` to the `select` and call `invalidateQueue` after the transaction,
> or a shop will keep being handed a killed job.

`cancel` uses `ownerFilter`, **not** `visibleFilter` (`:728`): a printer operator
may fulfil an order, never delete one.

### There is no expiry sweep for orders

Nothing deletes abandoned `AWAITING_PAYMENT` orders. They are harmless — they
hold no paper (see [domain-rules §4](./domain-rules.md#4-paper-accounting)), are
invisible to every printer path, and consume no serial. `PaymentsService` sweeps
unsettled *transactions* (`payments.service.ts:872`); the orders themselves
accumulate. See [domain-rules §7](./domain-rules.md#7-standing-risks-accepted).

---

Next: [domain-rules.md](./domain-rules.md) ·
[ownership-and-access.md](./ownership-and-access.md) · back to the
[index](./README.md).

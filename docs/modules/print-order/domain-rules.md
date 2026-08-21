# Print-order — domain rules

The properties this module holds up, and how each one is easy to break.
Back to the [index](./README.md).

Read this before editing any order path. Most of the code here looks redundant
until you know which bug it closes.

---

## 1. The lifecycle

```mermaid
stateDiagram-v2
    direction LR
    [*] --> AWAITING_PAYMENT : PrintOrderService.create (:575)
    AWAITING_PAYMENT --> RECEIVED : <b>PaymentsService.promoteOrder only</b><br/>verified SUCCESS · serialNo minted
    AWAITING_PAYMENT --> [*] : DELETE /:id — cancel (:727)
    RECEIVED --> PRINTED : shop, update-status · <b>paper leaves the tray</b>
    RECEIVED --> SENT : legal — skips PRINTED · <b>paper leaves the tray</b>
    PRINTED --> SENT : shop, update-status
    SENT --> [*] : handed to the customer

    RECEIVED --> RECEIVED : equal rank — retried batch is idempotent
    PRINTED --> PRINTED : ''
    SENT --> SENT : ''
```

`STATUS_RANK` (`print-order.service.ts:68`) is the ordering everything else is
built on:

| Status | Rank | Written by | Reachable as a target? |
|---|---|---|---|
| `AWAITING_PAYMENT` | 0 | `create` only | **No** — absent from the DTO enum, and excluded by `reachableFrom` |
| `RECEIVED` | 1 | `PaymentsService.promoteOrder`, or a shop re-asserting it | yes |
| `PRINTED` | 2 | shop | yes |
| `SENT` | 3 | shop | yes |

### `AWAITING_PAYMENT` is unfulfillable by four independent gates

That redundancy is deliberate. All four must fail before an unpaid job reaches a
shop:

1. It is not a member of `dto/update-order-status.dto.ts:11`, so it cannot be a
   **target**.
2. `updateStatuses` refuses any order currently in it (`:1000`), so it cannot be
   a **source**.
3. `reachableFrom` filters `rank > 0` (`:92`), so the write itself would refuse
   even if 1 and 2 were bypassed.
4. Every printer-facing read requires a `SUCCESS` payment as well as the status
   — `findPrinterOrders` (`:894`), `visibleFilter` (`:170`), `reportProgress`
   (`:1127`), `PrintService.printerFilter` (`print.service.ts:73`),
   `FileProcessService.isPrinterForFile`.

Gate 3 is the one worth understanding: the rule is expressed **as a `where`
clause rather than a comparison**, so it is enforced by the write itself and
cannot go stale between the read and the update (`:80`).

---

## 2. What may transition to what

`reachableFrom(target)` (`:85`) returns every status whose rank is
`> 0 && <= STATUS_RANK[target]`.

| Target | Legal current statuses |
|---|---|
| `RECEIVED` | `RECEIVED` |
| `PRINTED` | `RECEIVED`, `PRINTED` |
| `SENT` | `RECEIVED`, `PRINTED`, `SENT` |
| anything unrecognised | *(empty — the write refuses rather than guessing)* |

- **Forward-only.** A shop could otherwise walk `SENT` back to `RECEIVED` and put
  a fulfilled job back in its own queue — or, worse, use the status column as a
  free-form field no downstream reader can trust.
- **Equal ranks pass**, so a retried batch is idempotent rather than a 400. The
  print client does retry.
- **`RECEIVED → SENT` is legal** and skips `PRINTED` entirely. This is why the
  paper decrement fires on `SENT` too (§4).

---

## 3. All-or-nothing

`updateStatuses` rejects the **whole batch** on any of five conditions
(`:965`, `:986`, `:990`, `:1000`, `:1017`) and rolls the transaction back on a
sixth (`:1046`). Partial application is never an outcome.

| Condition | Status | Verbatim message |
|---|---|---|
| An order id repeats in the batch | 400 | `Each order may appear only once in a batch` |
| Any id does not exist | 404 | `Some orders not found` |
| Any order belongs to another printer | 403 | `You do not have permission to update orders: 4, 7` |
| Any order is still `AWAITING_PAYMENT` | 403 | `Orders are awaiting payment and cannot be updated: 4, 7` |
| Any transition moves backwards | 400 | `Orders cannot move backwards: 4 (SENT → RECEIVED)` |
| A row changed mid-transaction | 400 | `Order 4 changed while this batch was being applied; nothing was updated. Re-read the order and retry.` |

**Duplicates are refused rather than resolved.** The updates run in a transaction
in array order, so the final status would be whichever happened to be last —
there is no defined outcome to pick (`:963`).

Order creation is all-or-nothing too, but in the other direction: the order and
every `Print` row are written in one `$transaction` (`:563`), so an order never
exists with a partial set of line items — which would misprice it, since payments
sums the persisted rows.

---

## 4. Paper accounting

Two **independent pools** per printer, both on the `Printer` row:

| Pool | Stored | Reserve floor | Refilled by |
|---|---|---|---|
| Plain paper | `storedPlainPages` (schema `:166`) | `minPlainPageThreshold` (default 30) | `POST /api/printer/:id/paper` → `printer.service.ts:149` |
| Blue banner | `storedBannerPages` (schema `:179`) | `minBannerPageThreshold` (default **0**) | `POST /api/printer/:id/banner-paper` → `printer.service.ts:167` |

### The availability rule

`assertPaperAvailable` (`:447`), run at placement, **after** pricing:

```
plainSheetsRequired  = Σ sheetsForPrint(line item)      # cost.ts:344
bannerSheetsRequired = BANNER_SHEETS = 1                # cost.ts:56, per ORDER

committed  = Σ (plain|banner)SheetsRequired
             WHERE printerId = P
               AND status IN (RECEIVED, PRINTED, SENT)
               AND paperDeductedAt IS NULL              # :476

available  = stored − committed
spare      = available − minThreshold
accepted   ⟺  required <= spare                          # inclusive
```

**Availability is not simply the stored figure.** An order that is paid but not
yet printed has already claimed its paper — it just has not taken it out of the
tray. Counting only `storedPlainPages` would let ten orders arrive in a minute,
each see a full tray, each be accepted, and nine of them stall at
`OUT_OF_PAPER` having already taken the customer's money.

**`AWAITING_PAYMENT` is deliberately excluded from `committed`.** Those orders
are unfulfillable by construction and most of them are abandoned checkouts;
letting one hold paper hostage would take a shop offline for nothing. This is
also why nothing needs to sweep them.

**The plain pool is checked first** (`:489` before `:508`), so an order short on
both is refused with the plain message. The messages name the shortfall rather
than saying "out of paper", so the customer can see that a smaller job would go
through and the shop can see how much to load. `spare` is clamped at 0 in the
message (`:498`) because a negative number means the tray is already below its
reserve — a fact about the printer, not about this order.

**The reserve is inclusive**: landing exactly on the threshold is accepted. With
a threshold of 30 and a 4-sheet order, 34 stored is accepted (leaves exactly 30);
33 is refused.

### The exactly-once deduction

Both counts are **frozen onto the order** at creation (`:585`, schema `:229`,
`:235`) and subtracted when the order reaches `PRINTED` or `SENT` (`:1068`).
Recomputing at print time would let an edit to the line items change what the
tray is charged; the check that accepted the order and the deduction that pays
for it must be the same numbers.

The guard is `paperDeductedAt IS NULL` (schema `:245`), **not** the status
transition — because the transition is idempotent and the decrement must not be.
Full mechanics: [workflows §6](./workflows.md#6-paper-decrement).

**Both stored counts may go negative** and are not clamped (schema `:163`). A
machine that printed on paper the backend did not know about is a real state,
and clamping at zero would hide it. The placement check reads a negative value as
"no paper", which is the right answer.

### The rollout hazard

`storedBannerPages` defaults to `0` and `minBannerPageThreshold` to `0`. Existing
printers therefore have an **empty banner pool** and will refuse every order
(`bannerSheetsRequired = 1 > spare = 0`) until stock is entered through
`POST /api/printer/:id/banner-paper`, even with a full plain tray. See
[`docs/changelog/2026-08-15-banner-paper-pool.md`](../../changelog/2026-08-15-banner-paper-pool.md).

### The accepted race

The availability read (`:476`) and the order write (`:563`) are not serialised,
so two orders placed in the same instant can both pass against the same last
sheets (`:441`). The window is small and the failure mode is a job that waits for
a refill — **not a mischarge**. A `SELECT … FOR UPDATE` on the printer row would
close it and serialise every order on a shop behind one lock, which is a worse
outcome than an occasional over-commit.

---

## 5. Duplex, N-up and the odd last side

Pricing counts **printed sides**; paper counts **sheets**. Conflating the two
over-consumed every duplex order by half.

```
selected pages → group by pagesPerSlide → physical sides (ceil)
                                        ├─ pricing:  one charge per side
                                        └─ paper:    duplex ? ceil(sides/2) : sides,  × copies
```

Both derive from the same `selectPageIndices` and `physicalSideCount` helpers
(`cost.ts:161`, `:183`) on purpose: the pages a customer is charged for and the
pages we reserve paper for must be the same pages.

**The odd last side of a duplex job bills from the `SINGLE_SIDED` row**
(`cost.ts:309`). The last sheet of an odd-length duplex job has a blank back — it
went through the machine as a single-sided print. Charging it as duplex made the
customer pay the duplex rate for a sheet that was never duplexed. Notes:

- The unit is the **physical side**, not `totalPages`: under N-up, 5 pages 2-up
  is 3 sides, and it is the 3 that decides oddness.
- Tier selection is untouched — the odd side still prices from its own ink
  coverage, just against a different row.
- Every copy is the same document, so every copy has the same odd last sheet;
  `× copies` is applied after (`cost.ts:322`).
- A missing `SINGLE_SIDED` row on the card is a **refusal**, never a fallback to
  the duplex rate (`cost.ts:273`) — falling back would silently restore the bug,
  and the customer would never know they had been overcharged.
- Rounding is per copy on the paper side too: 4 copies of a 3-side duplex job is
  8 sheets, not 6.

`pagesPerSlide` is capped at `MAX_PAGES_PER_SLIDE = 16` in **two** places — the
DTO (`create-print-order.dto.ts:75`) and `cost.ts:247`. It divides the per-side
charge and is the step of the grouping loop, so an unbounded value is both an
unbounded discount and a non-terminating loop. It is deliberately still a
compile-time constant while the rates are not: it is also a validation bound, so
making it editable would let a pricing change widen what the API accepts
(`cost.ts:36`).

Full changelog: [`2026-08-12-duplex-odd-page-and-paper-stock.md`](../../changelog/2026-08-12-duplex-odd-page-and-paper-stock.md).

---

## 6. Serial numbering

`OrderSerialService.assignSerial` (`order-serial.service.ts:32`) mints
`DD-XXX` — day of month, then a counter starting at `FIRST_SERIAL_SEQ = 100`
that resets daily, **per printer**.

| Property | Where | Why |
|---|---|---|
| Minted at verified payment success, not at create | `payments.service.ts:663` | abandoned checkouts never consume a number |
| One `INSERT … ON CONFLICT DO UPDATE … RETURNING` | `order-serial.service.ts:56` | one statement, one row lock, no read-then-write gap. Prisma's `upsert` would split it, and two payments settling in the same instant would read the same `lastSeq` and hand out the same number |
| The order write is `updateMany({id, serialNo: null})` | `:79` | if a concurrent settlement already numbered this order, write nothing rather than overwrite. `updateMany` because a conditional update on a non-unique predicate cannot use `update`, which throws on zero rows |
| Idempotent — an order that has a serial keeps it | `:45` | a gateway can deliver both a browser callback and an IPN for one transaction, and neither may renumber an order the counter staff have already been told about |
| The day boundary is **local (`Asia/Dhaka`)**, not UTC | `src/lib/util/order-serial.ts:34` | containers run UTC; a UTC day rolls the counter at 6 AM local and stamps late-evening orders with yesterday's date |
| Not fixed-width | `:54` | a printer past 999 in one day grows to `12-1000` rather than wrapping onto a number someone already holds. **Do not assume three digits when displaying these.** |
| Failure is logged, not fatal | `payments.service.ts:664` | the money has already moved |

`@@unique([printerId, serialDate, serialSeq])` on `PrintOrder` (schema `:265`) is
the last line of defence if all of the above is bypassed.

Full changelog: [`2026-08-08-print-order-serial.md`](../../changelog/2026-08-08-print-order-serial.md).

---

## 7. Standing risks (accepted)

Known, deliberate, and written down so nobody "discovers" them twice.

**The paper-availability race** (§4). Two orders in the same instant can
over-commit the last sheets. Accepted: the failure mode is a wait, not a
mischarge.

**Abandoned `AWAITING_PAYMENT` orders accumulate.** Nothing sweeps them. They
hold no paper, are invisible to every printer path, consume no serial, and their
files are released by `DELETE /:id`. The cost is table growth.

**An `OFFLINE` printer strands paid customers by construction** (schema `:837`).
`cancel` refuses any order with a `SUCCESS` payment, so a paid `RECEIVED` order
on an `OFFLINE` printer can be neither printed nor cancelled by anyone. Prefer
`DRAINING`.

**There is no refund path.** `PaymentStatus.REFUNDED` has no writer; refunds
happen in the aamarPay dashboard. Every "cannot be cancelled" refusal in
`cancel` follows from this.

**Queue freshness is eventually consistent for up to 10 seconds** if a version
bump is lost (a crash between commit and `INCR`, or a Redis blip). See
[caching §4](./caching.md#4-the-offline-bypass).

**`findAll` is genuinely unscoped.** `GET /print-order` returns every customer's
orders, gated only by the `PRINT_ORDER_READ` permission (`:653`). That is the
control; there is no tenant filter behind it.

**A guest order is reachable by anyone holding the cookie.** That is what the
guest session *is*. The hard limit is `userId: null` in the guest filter — a
stale cookie can never re-reach a row an account has claimed. See
[ownership-and-access §2](./ownership-and-access.md#2-the-three-filters).

---

## 8. Things that look like cleanups and are not

A checklist for reviewing a diff that touches this module.

| Tempting change | What it breaks |
|---|---|
| Create the order as `RECEIVED` "since we're about to charge them anyway" | A client that ignores `gateway_page_url` gets a free fulfillable order (#5) |
| Add an `AWAITING_PAYMENT` member to `dto/update-order-status.dto.ts` | Removes gate 1 of four; a shop could park a paid order back as unpaid |
| Promote an order to `RECEIVED` from anywhere but `PaymentsService.promoteOrder` | The one rule. Server-to-server verification stops being the gate |
| `updateMany` → `update` in `promoteOrder` | A replayed callback resets a `PRINTED` order to `RECEIVED` and reprints it |
| Delete the order row when the payment session fails | A compensating write on the failure path of a write we did not make; also destroys the record of what the customer tried to buy |
| Key the paper decrement off the status transition instead of `paperDeductedAt` | Every retried batch subtracts the sheets again |
| Skip the decrement on `SENT` because "PRINTED already did it" | `RECEIVED → SENT` skips `PRINTED` entirely and consumes paper just the same |
| Clamp `storedPlainPages` at zero | Hides a machine that printed on paper we did not know about |
| Read the rate card inside the per-line-item loop | Half an order priced at the old rates, half at the new, one `rateCardId` explaining neither |
| Sum the **unrounded** costs for `expectedAmount` | Drifts by a fraction of a Tk and trips the payments cross-check |
| Add a `?? 0` fallback anywhere in `cost.ts` | An unpriceable job becomes a free print order |
| Default unknown ink coverage to the cheap tier | A corrupt coverage array becomes the cheapest possible input |
| Let a `CUSTOM` range that selects no existing page price at 0 | Same bug as failing to parse it |
| Charge the odd last duplex side at the duplex rate | Restores the overcharge; the customer never finds out |
| Recompute `plainSheetsRequired` at print time | The acceptance check and the deduction stop agreeing |
| Drop the `alreadyPrinted` pre-check because `P2002` is caught anyway | The constraint cannot name which files collided |
| Drop the `P2002` catch because the pre-check exists | Read-then-write; two concurrent orders still race |
| `include: { fileProcess: true }` on any printer-facing read | Ships `fileKey`/`fileUrl` — an R2 object key — out of the API |
| Add `payments: true` to any order query | Ships `initResponse`, `callbackPayload`, `gatewayPageUrl`, `riskLevel`, `bankTranId`. Use `PAYMENT_SUMMARY_SELECT` (`:59`) |
| Return 403 instead of 404 for a foreign order id | Confirms the row exists |
| Widen the guest filter to `anonId` alone | A stale cookie re-reaches rows an account has claimed |
| Honour a presented `anonId` when `userId` is set | Widens what a stolen guest cookie reaches, for no gain |
| Add `userId`/`anonId` back to `CreatePrintOrderDto` | Ownership spoofing (#7). `print-order.service.spec.ts:1858` asserts their absence |
| Move `assignSerial` onto `PrintOrderService` | Closes a `PrintOrderModule ⇄ PaymentsModule` cycle |
| Replace the raw counter `INSERT … ON CONFLICT` with Prisma `upsert` | Two settlements hand out the same serial |
| Compute the serial day in UTC | Counter rolls over at 6 AM local |
| Cache the empty page an `OFFLINE` printer gets | The shop's queue stays empty for a further TTL after it comes back online |
| Call `invalidateQueue` inside the transaction | A rollback invalidates for nothing; worse, a concurrent poll repopulates from the pre-commit snapshot and pins the stale list for a full TTL |
| Cache the queue on the raw `page`/`limit` query params | `1`, `1.0`, `01`, `1e0` mint four keys; unbounded keys on a `noeviction` Redis is a DoS on the payment queue |
| Gate `update-status` on `Printer.state` | A retired or broken printer's stock can never be reconciled |
| Add a PATCH route using `UpdatePrintOrderDto` | Lets a caller alter a line item — and therefore the price — of an order that may already be paid |

---

Next: [ownership-and-access.md](./ownership-and-access.md) ·
[integration.md](./integration.md) · back to the [index](./README.md).

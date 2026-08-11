# Odd-page duplex pricing, printer paper stock, printer kill switch

**Shipped:** 2026-08-12 – 2026-08-13 · **Branch:** `dev` · **Migrations:** `20260812000000_printer_paper_stock`, `20260813000000_printer_state`

Three changes to when and what a printer will print. The first two come down to
counting sheets instead of pages; the third is a switch for turning a machine off.

**1. An odd-length double-sided job no longer pays the duplex rate for its last sheet.**
That sheet's back is blank — it went through the machine single-sided — so it is now
billed from the single-sided row.

**2. A printer knows how much paper it is holding.** Orders are refused up front when the
machine cannot finish them without dropping below a reserve, and the count goes down when
the order prints. Before this, an order against an empty tray was accepted, paid for, and
then stalled at `OUT_OF_PAPER` with the customer's money already taken.

**3. A printer can be turned off.** `Printer.state` is a three-way switch: `ONLINE`,
`DRAINING` (refuse new orders, finish the paid queue) and `OFFLINE` (also withhold that
queue from the machine). Before this the only "off" was unlinking the operator account,
which stops new orders *and* strands everything already in the queue.

Backend code: `src/lib/cost.ts` (`calculateCostWithCoverages`, new `sheetsForPrint`,
new `BANNER_SHEETS`), `src/printing/print-order/print-order.service.ts`
(`assertPaperAvailable`, `updateStatuses`, `findPrinterOrders`), `src/printer/*`.

---

## 1 · Odd-page duplex pricing

### The rule

| Rule | Meaning |
| --- | --- |
| Applies to | `sides: "DOUBLE_SIDED"` only |
| Trigger | An **odd number of physical sides** on that line item |
| Effect | The **last** side is charged from `<printColor>_SINGLE_SIDED` instead of `<printColor>_DOUBLE_SIDED` |
| Tier | Unchanged — the odd side still prices from its own ink coverage |
| Copies | Applies once **per copy** — every copy has the same blank back |

Oddness is decided on **physical sides after N-up grouping**, not on the page count. Under
2-up, a 6-page document is 3 sides — odd — even though 6 is even.

```
3 pages, DOUBLE_SIDED, B_W
  side 1  ->  B_W_DOUBLE_SIDED[tier]
  side 2  ->  B_W_DOUBLE_SIDED[tier]
  side 3  ->  B_W_SINGLE_SIDED[tier]     <- blank back
```

### What changes for a client

**Nothing in any request or response shape.** Prices are computed server-side and always
were; `Print.cost` simply comes back different for the affected jobs. There is no field to
send and no flag to set.

**On the seeded rate card, no price changes at all.** `prisma/seed.ts` sets the same rate
for single- and double-sided (2.0 B_W, 3.0 COLOR), so the two rows are interchangeable. The
rule only becomes visible once a card is activated whose `SINGLE_SIDED` rates differ from
its `DOUBLE_SIDED` ones — which is the normal case, since duplexing is usually cheaper.

If you show a price estimate client-side, it must now account for this or it will disagree
with the server on every odd-length duplex job.

**Existing orders are untouched.** `Print.cost` is persisted at placement and
`PaymentsService` reprices from those rows, never from the card. No backfill, no
re-pricing.

---

## 2 · Printer paper stock

### The rules

| Rule | Meaning |
| --- | --- |
| Unit | **Sheets**, not pages. A duplex job is `ceil(sides / 2)` sheets |
| Banner | **+1 sheet per order** — the separator carrying `serialNo`. Per order, not per print |
| Copies | Rounded per copy: 4 copies of a 3-side duplex job is **8** sheets, not 6 |
| Reserve | Inclusive — landing exactly on `minPageThreshold` is accepted |
| Committed | Paid-but-unprinted orders hold their sheets; new orders cannot claim them |
| Unpaid | `AWAITING_PAYMENT` orders hold **nothing** — an abandoned checkout must not take a shop offline |
| Deducted | Once, on `→ PRINTED` or `→ SENT`. Re-sending the status deducts nothing further |
| Negative | Allowed. It means the machine printed on paper we did not know about |

The arithmetic, in full:

```
sheetsRequired = Σ sheetsForPrint(print) + 1
available      = printer.storedPages − Σ sheetsRequired of orders
                                        in (RECEIVED, PRINTED, SENT)
                                        with paperDeductedAt IS NULL

accepted  ⟺  available − sheetsRequired >= printer.minPageThreshold
```

Worked, with `minPageThreshold: 30` and a 4-page single-sided order (4 + 1 banner = 5):

| `storedPages` | After printing | Result |
| --- | --- | --- |
| 33 | 28 | **Refused** — below the reserve |
| 35 | 30 | Accepted — the floor is inclusive |

> **Every existing printer stops accepting orders when this deploys.** `storedPages`
> defaults to `0`, so each machine needs its tray count entered before it will take
> anything. This is deliberate — defaulting high would have made the check a no-op nobody
> noticed was unconfigured — but it means **entering stock is a required deployment step**,
> not a follow-up.

---

## 3 · Printer kill switch

### The rules

| `state` | New orders from the website | The machine's poll (`/my-printer-orders`) | `update-status` |
| --- | --- | --- | --- |
| `ONLINE` | accepted | paid queue | works |
| `DRAINING` | **refused `400`** | paid queue | works |
| `OFFLINE` | **refused `400`** | **empty page** | works |

- **`DRAINING` is the everyday off** — closing time. The door shuts and the machine
  finishes what customers have already paid for. This is what a normal toggle should set.
- **`OFFLINE` is the emergency stop** — broken, stolen, being moved.
- **`update-status` is never gated.** An operator has to be able to mark work done on a
  closed machine, including work printed by hand, and the paper deduction from change 2
  has to follow it — otherwise a retired printer's stock is wrong forever.

> ⚠️ **`OFFLINE` strands paying customers.** `cancel` refuses to delete any order carrying
> a `SUCCESS` payment — the money moved, and there is no refund path in this codebase. A
> paid `RECEIVED` order on an `OFFLINE` printer can be neither printed, nor cancelled, nor
> refunded, by anyone, through any endpoint. **Set `DRAINING`, let the queue empty, then go
> `OFFLINE`.** If your admin UI offers `OFFLINE` as a one-click action, put this in front of
> the person clicking it.

### Not to be confused with

`FleetControl.killSwitch` and `Device.held` already exist and sound like this, but they
stop machines **updating their software** — a different lever with a different blast
radius. That is why this one is `Printer.state` and not another "kill switch".

Nor is it the same as `connectedUserId: null`. That means no operator account is linked,
which is incidental rather than deliberate, and it *also* breaks fulfilment: both the poll
and `update-status` resolve the printer through that column, so clearing it to close a shop
leaves the paid queue unreachable.

---

## Re-implementing the changed contracts

Everything below is additive. No field was removed or renamed, and no existing request
shape changed.

### `POST /api/print-order` — three new `400`s

Request body: **unchanged.** Three new refusals, none of which reach the payment gateway.

**Printer turned off** — checked first, immediately after the printer lookup:

```jsonc
// 400 — state: DRAINING
{
  "statusCode": 400,
  "message": "Printer 3 is not accepting new orders right now. It is finishing the jobs already in its queue — please try again later, or choose another printing point.",
  "requestId": "..."
}

// 400 — state: OFFLINE
{
  "statusCode": 400,
  "message": "Printer 3 is out of service. Please choose another printing point.",
  "requestId": "..."
}
```

**What to change:** treat these as two different things. `DRAINING` is temporary and
self-resolving — offer "try later" *and* another printing point, and refresh any cached
printer list. `OFFLINE` is not — steer to another printing point and don't offer a retry
against this one. Neither is a mistake in the user's request, so don't render them against
a form field.

The state check runs **before** the paper check, so a printer that is both closed and empty
reports that it is closed. Refilling it would not have helped.

**Not enough paper** — checked after pricing, still before the gateway (so a rejected order
never reaches aamarPay and never takes money):

```jsonc
// 400
{
  "statusCode": 400,
  "message": "Printer 3 does not have enough paper for this order (needs 5 sheets, 2 available above its 30-sheet reserve). Please try a smaller job or another printing point.",
  "requestId": "..."
}
```

**What to change:** handle this as a printer-state failure, not a form-validation error —
don't render it against a field. The message names both numbers, so a user can see that a
smaller job would go through. When the "available" figure is `0` the tray is already at or
below its reserve and *nothing* will fit; steer to another printing point rather than to
fewer copies.

### Print order objects — two new fields

Returned everywhere an order is (`GET /api/print-order`, `/my-prints`,
`/my-printer-orders`, `/:id`):

```jsonc
{
  "id": 15,
  "status": "RECEIVED",
  "platformFee": 1,
  "sheetsRequired": 6,           // number  — sheets this order consumes, banner included
  "paperDeductedAt": null,       // string | null — set when the sheets left the tray
  // ...unchanged fields
}
```

**What to change:** nothing is required. `sheetsRequired` is useful if you want to show
"this job needs 6 sheets" before checkout; `paperDeductedAt` is an internal
exactly-once marker and is not worth displaying.

### `POST /api/print-order/update-status` — new side effect

Request and response: **unchanged.** Moving an order to `PRINTED` or `SENT` now also
subtracts its `sheetsRequired` from the printer's `storedPages`, in the same transaction.

**What to change:** nothing in the call itself — but if you cache or display printer stock,
invalidate it after a status update. The deduction is guarded on `paperDeductedAt`, so the
print client's existing retry behaviour (it re-reports orders it has already marked
printed) is safe and will not double-deduct.

### `GET /api/print-order/my-printer-orders` — empty when `OFFLINE`

Request and response shape: **unchanged.** A printer whose `state` is `OFFLINE` now returns
an empty page whatever is queued:

```jsonc
// 200
{ "data": [], "meta": { "total": 0, "page": 1, "limit": 10, "totalPages": 0 } }
```

**What to change:** nothing in the print client — an empty poll is already the normal "no
work" case, which is exactly why this is a `200` and not a `403`. Worth knowing when
debugging "the printer stopped picking up jobs": check `state` before checking the queue.
`DRAINING` does **not** affect this route.

### `POST /api/printer` and `PATCH /api/printer/:id` — three new optional fields

```jsonc
{
  "name": "Front desk HP",
  "printingPointId": 1,
  "connectedUserId": 9,
  "state": "ONLINE",             // "ONLINE" | "DRAINING" | "OFFLINE", optional, default "ONLINE"
  "storedPages": 500,            // number, optional, min 0, default 0  — ABSOLUTE, sets the count
  "minPageThreshold": 30         // number, optional, min 0, default 30
}
```

All three are also returned on every printer object from `GET /api/printer` and
`GET /api/printer/:id`.

**What to change:** add the fields to any printer create/edit form. Note `storedPages` here
**sets** the value — use it for an admin correcting a wrong figure, not for a refill.

**`state` is the whole kill switch — there is no dedicated route.** Turning a printer off is
a one-field `PATCH`:

```jsonc
// PATCH /api/printer/3
{ "state": "DRAINING" }
```

Default any on/off control to `DRAINING`, and gate `OFFLINE` behind the warning above.

### `POST /api/printer/:id/paper` — new endpoint

**Permission:** `PRINTER_WRITE`. This is what a "refilled the tray" button calls.

```jsonc
// POST /api/printer/3/paper
{ "addPages": 500 }              // integer, required, min 1, max 100000
```

```jsonc
// 201 Created — the printer, with its new count
{
  "id": 3,
  "name": "Front desk HP",
  "printingPointId": 1,
  "connectedUserId": 9,
  "storedPages": 994,
  "minPageThreshold": 30
}
```

**What to change:** use this rather than a `PATCH` for refills. It **adds** in the
database, so an order printing at the same moment is not undone — a read-modify-write
through `PATCH` would hand back the sheets that order just consumed. `addPages` must be
positive; removing paper is a correction, and belongs in a `PATCH`.

Errors: `400` (missing/non-integer/out-of-range `addPages`), `401`, `403` (lacks
`PRINTER_WRITE`), `404` (no such printer).

---

## Where the full rules live

- Pricing, incl. the odd-side rule — [`docs/modules/pricing/api-contract/README.md`](../modules/pricing/api-contract/README.md)
- Paper availability at placement — [`docs/modules/print-order/api-contract/README.md`](../modules/print-order/api-contract/README.md#paper-availability)
- Printer state, and the `OFFLINE` warning — [`docs/modules/printer/api-contract/README.md`](../modules/printer/api-contract/README.md#printer-state) *(new)*
- The printer endpoints — [`docs/modules/printer/api-contract/README.md`](../modules/printer/api-contract/README.md) *(new)*
- When paper is deducted, and where state sits in the lifecycle — [`docs/modules/print-order-lifecycle.md`](../modules/print-order-lifecycle.md)
- The error text — [`docs/error-catalog.md`](../error-catalog.md)

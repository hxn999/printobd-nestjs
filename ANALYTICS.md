# PrintoBD — Analytics & Metrics Plan

## Context

PrintoBD is a campus print marketplace: `Varsity → PrintingPoint → Printer → Device`. A student (signed-in or guest) uploads a file, the worker extracts `totalPages` + per-page `inkCoveragePct`, `src/lib/cost.ts` prices it, aamarPay collects, a verified payment promotes the order to `RECEIVED` and mints a `DD-XXX` serial, and an unattended Go client on the shop machine prints it.

**Today there is not a single analytics route in the codebase.** No `/stats`, `/metrics`, `/reports`, `/dashboard`. Observability is Loki logs only, 7-day retention, no metrics and no alerting (`docs/observability.md` says so explicitly). Every business question is answered by hand-written SQL over the fact tables, and several important questions cannot be answered at all.

Three structural gaps block the most valuable metrics:

1. **No time axis on orders.** `PrintOrder` has `createdAt` and nothing else — no `updatedAt`, no transition timestamps, no event table. You cannot measure time-to-print, time-to-collect, or how long a paid order sat unfulfilled. `Print` has no timestamps at all.
2. **No persisted billable units.** `Print.cost` is stored, but the number of physical sides, sheets, and coverage tiers that produced it are not. Recovering volume means re-running `calculateCostWithCoverages`'s selection logic in a report query.
3. **No shop-side money model.** `PLATFORM_FEE = 1 Tk/order` is the only margin anywhere in the schema. There is no payout, settlement, commission, or shop-ledger table — so contribution margin per campus, and therefore any expansion decision, is currently unmeasurable.

This plan (a) catalogues the metrics worth having with their exact source in the current schema, and (b) specifies the instrumentation needed to unlock the rest.

Two revenue levers are already built and sitting dormant, and metrics should be pointed at both:
- **Coverage tiering is wired but inert.** `coverageTier()` buckets at ≤10% / ≤50% / else, but `RATE_CARD` holds the same price in all three tiers (2.0 B&W, 3.0 colour). You already collect the data needed to price ink; you just don't charge for it.
- **Duplex is priced per side, same rate as simplex.** `DOUBLE_SIDED` halves your paper cost and earns the same revenue. Duplex share is a direct margin number nobody is watching.

---

## Part 1 — Metric catalogue

Legend: **[now]** = computable today from existing columns · **[needs E*]** = blocked on the enablement work in Part 2.

### A. Growth & demand — founders

| Metric | Source |
|---|---|
| Paid orders / day / printer | **[now]** `PrintOrderSerialCounter.lastSeq - 99`, keyed `(printerId, serialDate)`. Free, no table scan, already Asia/Dhaka-day aligned. |
| GMV (BDT) | **[now]** `Σ PaymentTransaction.amount WHERE status='SUCCESS'`, bucketed on `paidAt` |
| AOV, pages/order, files/order | **[now]** `PrintOrder` ⋈ `Print` ⋈ `FileProcess.totalPages` |
| Orders per campus / per printing point | **[now]** join up `Printer → PrintingPoint → Varsity` |
| Guest → account conversion | **[now]** count of orders claimed by `GuestClaimService.claimForUser` vs orders created with `anonId` |
| Activation: signup → first paid order | **[now]** `User.createdAt` vs `MIN(paidAt)` |
| Weekly signup-cohort retention | **[now]** orders per user per week-since-signup |
| Seasonality / exam-week spikes | **[now]** orders by `serialDate`, day-of-week and hour-of-day |
| Repeat rate, orders per active customer | **[now]** |

### B. Funnel & drop-off — where money leaks

Stage order: *upload → processed → attached to order → checkout opened → paid → printed → collected.*

| Metric | Source | Why it matters |
|---|---|---|
| Upload failure rate | **[now]** `FileProcess.status='FAILED' / total` | Splits worker parse failures from Redis-enqueue failures; both are visible drop-offs |
| **Orphan-file rate** | **[now]** `FileProcess DONE` with no `Print` row | The purest price-elasticity signal you have: the user saw the quote and walked. Track by page count and colour mode |
| **Checkout conversion** | **[now]** `SUCCESS` payments ÷ orders created | The single biggest leak. Orders abandoned at aamarPay hold `PENDING`, then age to `CANCELLED` at 45 min |
| Abandonment vs explicit cancel | **[now]** `CANCELLED` transactions split by whether a callback ever arrived (`callbackPayload IS NULL`) |
| Payment failure by instrument | **[now]** `PaymentTransaction.cardType`, `riskLevel`, `riskTitle` on `FAILED` | Tells you if bKash/Nagad/card fail at different rates — a fixable conversion loss |
| Verification hold rate | **[now]** `meta.verification.attempts > 0` on `PENDING` | Gateway flakiness, customer money in limbo |
| Order-delete rate | **[now]** orders that vanished in `AWAITING_PAYMENT` (needs soft-delete or an event row to count properly — **[needs E1]**) |
| Session-reuse rate | **[now]** orders with >1 `PaymentTransaction` | Impatient-retry / double-tab volume |
| **Time-to-pay, time-to-print, time-to-collect** (p50/p95) | **[needs E1]** | The core service-quality numbers, currently unmeasurable |
| Orders printed within SLA | **[needs E1]** |

### C. Unit economics — investors & expansion decisions

| Metric | Source |
|---|---|
| **Take rate** = `Σ platformFee ÷ GMV` | **[now]** — headline number, and today it is ~1 Tk on a 20–40 Tk order, i.e. **2.5–5%**. Worth confronting explicitly |
| Print revenue vs platform revenue | **[now]** `Σ Print.cost` vs `Σ PrintOrder.platformFee` |
| Colour vs B&W revenue mix | **[now]** `Print.printColor` |
| **Duplex adoption** | **[now]** `Print.sides` — direct paper-cost lever |
| **N-up (`pagesPerSlide`) usage distribution** | **[now]** — it divides the per-side charge, so it is both a discount and an abuse surface. Watch the tail near `MAX_PAGES_PER_SLIDE = 16` |
| **Ink-coverage distribution across billed sides** | **[needs E2]** — the number that decides whether to switch the dormant tiers on. If most sides are tier 2 while you charge tier-0 prices, heavy documents are subsidised by light ones |
| Revenue per printing point / per varsity per month | **[now]** |
| **Contribution margin per campus** | **[needs E3]** — requires modelling what the shop keeps |
| Device payback period | **[needs E3]** |
| Sides & sheets sold | **[needs E2]** (today only `PrintOrderProgress.sheetsDone` exists, and it is overwritten per report, never accumulated) |

### D. Operator-facing — the shop dashboard

| Metric | Source |
|---|---|
| Today's / this-week's earnings & order count | **[now]** |
| Live queue depth: `RECEIVED` not yet `PRINTED` | **[now]** |
| Oldest unfulfilled paid order (age) | **[needs E1]** |
| Sheets printed | **[needs E2]** |
| Peak-hour heatmap (staffing) | **[now]** `paidAt` hour-of-day |
| Printer attention events per week, by `attentionReason` | **[now]** `PrintOrderProgress.attentionReason` — `OUT_OF_PAPER` frequency is a consumable-reordering signal |
| Device uptime / offline minutes | **[now]** `Device.lastCheckInAt`, `uptimeS`, `diskFreeBytes` |

### E. Ops & on-call alerting — money at risk

These map exactly to the five human-resolution states named in `docs/modules/print-order-lifecycle.md`, plus fleet health. All **[now]**.

| # | Alert | Query |
|---|---|---|
| 1 | Payment integrity alarm | `PaymentTransaction.status = 'INVALID'` — count > 0 pages someone |
| 2 | Dead verification job | depth of the `payment-verification` failed set (`removeOnFail: false`, so they persist). Queue lives in the **API** process, not the worker |
| 3 | Verification retries climbing | `PENDING` with `meta.verification.attempts >= 3` |
| 4 | Paid order with no serial | `status='RECEIVED'` ∧ `serialNo IS NULL` |
| 5 | **Paid, not printed** | `PrintOrder.status='RECEIVED'` ∧ `progress.state='FAILED'` — highest-severity silent failure in the system |
| 6 | Device offline | `lastCheckInAt < now() - 2 × FleetControl.checkIntervalS` (900 s default) |
| 7 | Shop offline | `Printer.connectedUserId IS NULL` — every order attempt there 400s with "not currently accepting orders" |
| 8 | Bad release | `DeviceUpdateResult.result IN ('swap_failed','start_failed')`; distinct devices per `pinnedVersion` approaching `PIN_HALT_THRESHOLD = 3` |
| 9 | Worker/queue stall | `FileProcess.status='PROCESSING'` older than N minutes |
| 10 | Gateway outage detector | orders created ÷ payments reaching `SUCCESS`, on a short rolling window |

### F. Capacity & scaling

| Metric | Source |
|---|---|
| Sheets/day per printer vs capacity → when to add a second printer at a point | **[needs E2]** |
| File-processing latency p50/p95 | **[now]** `FileProcess.updatedAt − createdAt` |
| Queue lag (`file-process`, `payment-verification`) | **[now]** BullMQ counts |
| **`DeviceLogEvent` table growth** | **[now]** — `docs/modules/devices/README.md` confirms there is no retention sweep; rows accumulate forever. Track size before it becomes an incident |
| R2 storage growth & cost per order | **[now]** |
| Upload-quota exhaustion rate (50/owner/day) | logs only — a counter is worth adding |

---

## Part 2 — Enablement work

Ordered by value-per-unit-effort.

### E1 — Order transition timestamps *(small, unblocks all timing metrics)*

Add to `PrintOrder` in `prisma/schema.prisma`:

```prisma
updatedAt  DateTime  @updatedAt
receivedAt DateTime?   // verified payment promoted it
printedAt  DateTime?
sentAt     DateTime?
@@index([status, receivedAt])
```

Written at exactly two sites, both of which already own the transition:
- `PaymentsService.promoteOrder()` — sets `receivedAt` in the same guarded `status: 'AWAITING_PAYMENT'` update that mints the serial.
- `PrintOrderService.updateStatuses()` — sets `printedAt` / `sentAt`. It is already bulk, forward-only and idempotent at equal rank, so guard the timestamp write on an actual rank increase.

Then add an append-only `PrintOrderEvent { id, printOrderId, fromStatus, toStatus, actorUserId?, at }` written from the same two sites. The denormalised columns serve dashboards cheaply; the event table serves audit, disputes, and "how many orders were deleted before paying".

New migration under `prisma/migrations/` following the existing `YYYYMMDDHHMMSS_name` convention; see `prisma/MIGRATIONS.md` for the two-step enum rule (not needed here — no enum changes).

### E2 — Persist billable units *(small, unblocks volume, COGS, and the tier decision)*

`calculateCostWithCoverages` in `src/lib/cost.ts` already computes everything needed and then throws it away, returning a bare number. Change it to return a breakdown:

```ts
{ cost: number, billedSides: number, sheets: number, tierCounts: [number, number, number] }
```

`physicalSidesCoverages.length × copies` is `billedSides`; `sheets` is that halved-and-ceiled for `DOUBLE_SIDED`; `tierCounts` is a tally of the existing `coverageTier(cov)` call in the summing loop. Persist onto `Print`: `billedSides Int`, `sheets Int`, `coverageTier0/1/2 Int`.

Update the single caller in the print-order service. **Do not change the returned `cost`** — it is the price of record that `PaymentsService.resolveOrderAmount` re-derives against, and any drift refuses the payment session.

Backfilling old rows is optional and lossy (page ranges and coverages are recoverable, but it is a batch job); new rows are what the metrics need.

### E3 — Shop payout & settlement model *(highest business value, largest design surface)*

Nothing in the schema records what a shop is owed or paid, so contribution margin, campus-level unit economics, and device payback are all unanswerable. Minimum viable model:

- `Printer.payoutPerSideBW` / `payoutPerSideColor` (or a `PrintingPointRate` table if rates should vary by campus and change over time — prefer this, with `effectiveFrom`, so historical orders reprice correctly).
- `ShopLedgerEntry { printerId, printOrderId, sidesBilled, grossAmount, shopShare, platformShare, periodKey, settledAt? }`, written once when an order reaches `RECEIVED`, snapshotting the rate in force — same snapshot discipline as `PrintOrder.platformFee`.

Once this exists, take rate, contribution margin, and payback all fall out of one table.

### E4 — Daily rollups *(makes dashboards cheap)*

`DailyPrinterMetric { date, printerId, paidOrders, gmv, platformFee, billedSides, colourSides, duplexSides, uniqueCustomers }`, computed by a nightly Nest cron over the previous Asia/Dhaka day. Dashboards read this; the fact tables are never scanned by a UI request. Backfillable from history at any time.

Same pass should carry a `DeviceLogEvent` retention sweep — the `@@index([level, receivedAt])` on that table exists specifically to make it cheap.

### E5 — Analytics module

New `src/analytics/` following the existing module shape (controller + service + DTOs, `PrismaService` injected, guarded by the RBAC pattern in `src/rbac/`):

- `GET /api/analytics/overview`, `/funnel`, `/revenue`, `/cohorts` — new `ANALYTICS_READ` permission, seeded in `prisma/seed.ts` alongside the existing `PRINT_ORDER_READ` / `RELEASE_READ` codes.
- `GET /api/analytics/my-printer` — operator-scoped, resolving the tenant from `Printer.connectedUserId` off the JWT exactly as the devices module does. **Never** accept a `printerId` from the client here.
- Reuse `MAX_PAGE_SIZE` and the `{total, page, limit, totalPages}` pagination meta already used by `GET /api/print-order`.
- Also worth adding while here: the **fleet read API** that `docs/modules/devices/README.md` flags as missing — `RELEASE_READ` is already seeded and guards nothing.

Always define "paid" the way the app does: `payments: { some: { status: 'SUCCESS' } }` **and** `status != 'AWAITING_PAYMENT'`. Never one without the other.

### E6 — Alerting

Observability is logs-only, so the cheapest correct path is a scheduled Nest cron running the ten queries in §E and emitting structured single-line JSON (`alert=<name> severity=<...> count=<n>`) that Loki can match, plus an optional webhook for severity ≥ warn. Alerts 1–5 are money-at-risk and should page; 6–10 are warn.

---

## Suggested sequencing

1. **E1 + E2** — two small migrations, two service edits. Unblocks the majority of the catalogue.
2. **E6** — ops alerting, using only what exists today. Highest urgency: real customer money can currently be stuck with nobody noticing.
3. **E5** — analytics module, founder + operator endpoints.
4. **E3 + E4** — payout model and rollups; the investor/expansion tier.

---

## Verification

- **Migrations:** `npx prisma migrate dev` locally, then confirm `prisma migrate diff` is empty against the committed schema. Check `prisma/MIGRATIONS.md` conventions before writing SQL by hand.
- **E2 must not move prices:** add a unit test asserting `calculateCostWithCoverages(...).cost` equals the current numeric return for a table of inputs, including `CUSTOM` page ranges, N-up, and the unknown-coverage default of 100%. `src/lib/cost.ts` already has adjacent tests to extend. Then run an end-to-end order → payment session and confirm `resolveOrderAmount` still agrees with `expectedAmount` (a mismatch refuses the session, so this fails loudly).
- **E1 timestamps:** run a full order through the sandbox aamarPay flow and assert `receivedAt` is set in the same transition that mints `serialNo`; call `update-status` twice with the same target and assert `printedAt` does not move on the idempotent second call.
- **Alerting queries:** seed each of the five human-resolution states deliberately in a scratch DB (an `INVALID` transaction, a `RECEIVED` order with `serialNo = null`, a `RECEIVED` order with `progress.state = 'FAILED'`) and confirm each alert fires exactly once.
- **Analytics endpoints:** extend `src/access-control.spec.ts` — assert `ANALYTICS_READ` is required on the platform routes, and that `/analytics/my-printer` returns only the caller's own printer's data when authenticated as a different operator.
- **Numbers sanity check:** cross-foot `Σ DailyPrinterMetric.paidOrders` for a day against `PrintOrderSerialCounter.lastSeq - 99` for the same `(printerId, serialDate)`. They must match; that counter is an independent witness computed by a completely different code path.

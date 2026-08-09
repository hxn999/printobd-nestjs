# Print order lifecycle — hardening plan

Audit of the NestJS side of the order lifecycle: upload → page/ink analysis →
order creation → aamarPay session → callback verification → `RECEIVED` → shop
fulfilment → print-client progress. The behaviour being audited is described in
[docs/modules/print-order-lifecycle.md](modules/print-order-lifecycle.md); this
is the list of what is wrong with it.

Successor to [hardening-plan.md](hardening-plan.md), whose 43 findings are all
closed. Those covered the paths a request travels. **These cover the paths
nobody sends a request down** — abandonment, partial failure, and cleanup —
which is why none of them showed up there: every one is reached by a customer
closing a tab, a process dying between two statements, or a row nobody deletes.

Numbering is this document's own. Code comments cite it as
`docs/lifecycle-hardening.md #N`, the same convention the previous plan used.

| # | Finding | Severity | State |
|---|---|---|---|
| 1 | Double charge on one order, no refund path | P0 | ✅ fixed |
| 2 | Nothing reconciles a payment that got no callback | P0 | ✅ fixed |
| 3 | Success is two non-atomic writes | P0 | ✅ fixed |
| 4 | An abandoned order permanently consumes its files | P1 | ✅ fixed |
| 5 | The shop receives the customer's whole payment record | P1 | ✅ fixed |
| 6 | Deletes leak R2 objects and 500 on ordered files | P1 | ✅ fixed |
| 7 | `PrintOrderProgress` is write-only | P1 | ✅ fixed |
| 8 | Callback routes have no dedicated rate limit | P2 | ✅ fixed |
| 9 | TOCTOU on two check-then-write pairs | P2 | ✅ fixed |
| 10 | Smaller items | P3 | mostly fixed |

---

## Findings

### 1. ✅ FIXED — Double charge on one order, no refund path

`resolveOrderAmount` gated only on `status === 'AWAITING_PAYMENT'`, and an order
stays in that state for as long as it goes unpaid — so `POST /payments/init`
minted an unlimited number of *simultaneously payable* aamarPay pages for one
order. Two tabs, or an impatient retry while the first callback was in flight,
produced two live sessions; paying both charged the customer twice, because the
second settlement verifies `SUCCESS` perfectly happily and `promoteOrder` is
idempotent. The extra money bought nothing, and `PaymentStatus.REFUNDED` has no
writer anywhere in the codebase to give it back with.

**Fix applied.** `createPaymentSession` now does find-or-create inside a
`$transaction` with `SELECT … FOR UPDATE` on the order row. A `PENDING`
transaction that has a `gatewayPageUrl` and is younger than
`ABANDONED_AFTER_MS` is returned as-is. Past that deadline the session is
abandoned by this module's own definition, so a fresh one is correct and the
stale row is left for the gateway to decide on.

> **Deliberately not a partial unique index.** The obvious schema-level guard —
> unique on `printOrderId` where `status IN ('INITIATED','PENDING')` — makes a
> legitimate post-deadline re-init fail with a P2002, and the only way to clear
> it is writing `CANCELLED` locally. That breaks the rule the whole module is
> built on: only the gateway's own record decides a payment's status. The row
> lock closes the same race without the conflict.

### 2. ✅ FIXED — Nothing reconciles a payment that never got a callback

`scheduleReconciliation` was reachable only from `validateAndFinalize`, i.e.
only when aamarPay actually called us. There was no cron and no repeatable job
in the repository. Two consequences, and the second is the expensive one:

- A customer who closes the checkout tab generates no callback at all. Nothing
  ever asked the gateway about them, so the 45-minute `ABANDONED_AFTER_MS` rule
  never got the chance to settle them `CANCELLED`. The lifecycle doc describes
  abandoned checkouts settling; in practice they held `PENDING` forever.
- A customer who **paid**, and then lost both the browser redirect and the IPN,
  was stranded exactly the same way. Money moved, order unfulfillable, and
  nothing in the system would ever look again.

**Fix applied.** `PaymentsService.sweepUnsettled()`, driven by a repeatable job
on the existing `payment-verification` queue every 10 minutes, enqueues
`reconcile` for every `INITIATED`/`PENDING` transaction older than 5 minutes.
Batches bounded at 200, oldest first; `scheduleReconciliation` already dedupes
against a retry that is queued or running. Registered with
`upsertJobScheduler`, not `add(…, { repeat })` — the scheduler is keyed on an id
we choose, so every boot and every replica converges on one schedule, and
changing the interval replaces the old one instead of leaving a ghost interval
firing forever with nothing in the code to say it exists.

### 3. ✅ FIXED — Success is two non-atomic writes

`settleFromGateway` marked the transaction `SUCCESS`, then called
`promoteOrder` outside any transaction — and everything inside `promoteOrder` is
deliberately non-fatal, because reporting a payment as failed over a counter row
would be far worse. A crash, a deploy or a DB blip between the two left a paid
transaction attached to an `AWAITING_PAYMENT` order, or one with no serial. The
documented self-heal was "a later callback re-runs it", and per #2 there might
never be one.

**Fix applied.** The sweep's second pass re-runs `promoteOrder` for every
`SUCCESS` transaction whose order is still `AWAITING_PAYMENT` or has
`serialNo = null`. `promoteOrder` is idempotent and its status write is guarded
on `AWAITING_PAYMENT`, so this is exactly the write the callback would have
made and it cannot walk a `PRINTED` order backwards.

> Chosen over wrapping the three writes in one `$transaction` because
> `assignSerial` opens its own, and Prisma will not nest them — unpicking that
> means threading a `tx` client through `OrderSerialService`, a refactor in
> money code to buy a guarantee the repair pass already provides.

### 4. ✅ FIXED — An abandoned order permanently consumes its files

Three deliberate decisions combined into a dead end nobody chose: the order row
survives a failed payment session on purpose, `Print.fileProcessId` is `@unique`
so a file backs exactly one print ever, and there was no cancel or delete route
on `PrintOrderController`. An abandoned checkout therefore locked its files
forever — retrying meant re-uploading, burning the 50/day
`UPLOAD_QUOTA_PER_DAY` and (before #6) orphaning an R2 object each time. Three
abandoned checkouts of a ten-file order cost 60% of a customer's daily quota,
and the error they saw named an order they could neither reach nor remove.

**Fix applied.** `DELETE /print-order/:id` → `PrintOrderService.cancel`.
Owner-scoped through the existing `ownerFilter` — the shop fulfils orders, it
never deletes them — and 404 on a foreign id like every other route there.
`Print` cascades from `PrintOrder`, so the delete frees the files; the response
returns `releasedFileProcessIds` so the client can re-offer them instead of
making the customer upload again.

Three separate refusals, because they are three different situations:

- status is not `AWAITING_PAYMENT` — the order is paid and owed;
- any `SUCCESS` payment exists — the belt-and-braces case, since #3's repair
  window is exactly when a `SUCCESS` payment can sit beside an
  `AWAITING_PAYMENT` order;
- a `PENDING` session younger than `ABANDONED_AFTER_MS` —
  `PaymentTransaction.printOrder` is `onDelete: SetNull`, so deleting under a
  live checkout would leave a transaction that can still settle `SUCCESS` with
  nothing to promote. That is money taken for an order that no longer exists.

The `SELECT … FOR UPDATE` pairs with the one in `createPaymentSession`, so a
cancel and an init for the same order serialise rather than interleave.

> **Not automated.** The sweep could plausibly delete day-old `AWAITING_PAYMENT`
> orders whose transactions have all settled non-`SUCCESS`, returning the quota
> without anyone asking. Deliberately left out: deleting a customer's data on a
> timer is a different decision from deleting it when they press the button, and
> it should not arrive as a side effect of this fix.

### 5. ✅ FIXED — The shop receives the customer's whole payment record

`payments: true` was passed to every order query, returning the entire
`payment_transaction` row: `initResponse`, `callbackPayload`,
`validationResponse`, `gatewayPageUrl`, `cardType`, `riskLevel`, `bankTranId`.
Those are raw gateway blobs carrying the customer's contact details, aamarPay's
risk scoring, and a **live payment URL** — and `findPrinterOrders` handed them to
the shop three lines below the comment explaining why the nested `fileProcess`
is narrowed to two columns.

**Fix applied.** `PAYMENT_SUMMARY_SELECT` (`id`, `status`, `amount`, `currency`,
`paidAt`, `createdAt`) in `print-order.service.ts`, applied in
`findPrinterOrders`, `findOne` and `findAll`. Mirrors `PRINT_SELECT` in
`print.service.ts`. `print-order.service.spec.ts` asserts the seven leaked
fields are absent from the select.

### 6. ✅ FIXED — Deletes leak R2 objects and 500 on ordered files

`FileProcessService.remove` deleted the database row and nothing else — there
was no delete method on `R2Service` at all — so every removed upload left its
document in the bucket with the one record of its key gone. Unbounded storage
growth, and a customer document nobody can see, account for or ever delete.

Separately, `Print.fileProcess` declares no `onDelete`, so Prisma's default
`Restrict` turned `DELETE /file-process/:id` on a file belonging to any order
into a raw P2003 and a **500** — on ordinary input, including for a file the
shop was about to print.

**Fix applied.** `R2Service.deleteObject` (returns `false` rather than throwing:
the row is already gone, and a bucket hiccup must not tell the customer their
delete failed when the only thing they can observe about it succeeded). `remove`
pre-checks `print.findUnique` and returns a 400 naming the order.

### 7. ✅ FIXED — `PrintOrderProgress` is write-only

Nothing read the table. `POST /print-order/:id/progress` was the only route that
touched it, `findPrinterOrders` did not include `progress`, and there was no
customer-facing endpoint — so the entire fourth state machine of the lifecycle
was written by the print client on every tick and read by nobody. `OUT_OF_PAPER`
and `PAPER_JAM` reached the database and no human ever saw them, and the
lifecycle doc's "`RECEIVED` with `progress.state = FAILED`" could not be noticed
without a SQL client.

**Fix applied.** `progress: true` in `findPrinterOrders` (the shop is who acts on
a jam) and in `findOne` (the customer is who asks why it is taking so long).
Both were already correctly scoped, so this is a select and not a new route. The
in-memory Prisma behind `access-control.spec.ts` gained the relation too, so the
tenant-isolation tests still exercise the real payload shape.

### 8. ✅ FIXED — Callback routes have no dedicated rate limit

`POST /payments/{success,fail,cancel,ipn}` are unauthenticated and CSRF-exempt by
design, and correctly so — a forged body achieves nothing. But per-IP throttling
was wrong for them in both directions:

- **Too loose.** Each hit on a real `tranId` blocks on a 10-second outbound
  lookup (`AamarPayProvider.SEARCH_TIMEOUT_MS`), and `settleAndRedirect` puts
  `tran_id` in the redirect query string, so every customer knows a valid one.
  100/min per IP is 100 held connections.
- **Too tight.** aamarPay's IPNs all originate from a handful of gateway hosts
  and shared one bucket, so at volume legitimate IPNs were 429'd — and a
  throttled IPN lands in exactly the "no callback arrived" case #2 must then
  clean up.

**Fix applied.** `AppThrottlerGuard` replaces `ThrottlerGuard` as the global
`APP_GUARD`. Identical everywhere except the four callback paths, which it keys
on `mer_txnid`/`tran_id` instead of the IP, with the same field precedence and
array-unwrapping as `PaymentsController#extractTranId`. A callback naming no
transaction falls back to the IP — it cannot trigger a gateway lookup, but
something with no identity must not be unlimited. The routes carry
`@Throttle({ default: { limit: 6, ttl: 60_000 } })`: enough for a browser
callback, an IPN and a couple of refreshes, while notifications about *different*
transactions stay unaffected.

The path list moved to `payments/payment-callback.paths.ts` and is now shared
with `csrf.ts`, so the CSRF exemptions and the throttle key cannot drift apart.

### 9. ✅ FIXED — TOCTOU on two check-then-write pairs

`alreadyPrinted` read and the transaction wrote, so two concurrent
`POST /print-order` naming the same `fileProcessId` both passed the check and one
hit the `@unique` as an uncaught **P2002 → 500**, on precisely the case the check
exists to turn into a readable 400. In `updateStatuses` the rank comparison ran
against a snapshot and the writes then went out unconditionally, so two
overlapping batches could still walk an order backwards — the one thing that
check exists to prevent.

**Fix applied.**

- `create` catches `P2002` and re-throws the 400. The pre-check stays: it names
  every offending file, which the constraint cannot.
- `updateStatuses` moved the guard into the write. Each row is an `updateMany`
  matching `{ id, printerId, status: { in: reachableFrom(target) } }`, where
  `reachableFrom` is every rank at or below the target excluding
  `AWAITING_PAYMENT` — so forward-only, printer ownership and the paid-order rule
  are all enforced by the statement itself. A row that moved underneath matches
  nothing, and a zero count throws inside an *interactive* transaction so the
  whole batch rolls back. The array form of `$transaction` could not do this: it
  has already committed by the time the counts can be inspected.

### 10. Mostly fixed — smaller items

**Fixed:**

- **`reportProgress` now requires a paid order.** It checked only that the order
  belonged to the caller's printer, so a device could report progress against an
  `AWAITING_PAYMENT` order. Harmless while nothing read the table — but #7 made
  `findOne` return `progress`, which would have turned it into a way to learn
  which unpaid orders a printer has. It now carries the same
  `status != AWAITING_PAYMENT` + `SUCCESS` payment clause as
  `findPrinterOrders`, `PrintService.printerFilter` and
  `FileProcessService.isPrinterForFile`.
- **Real customer details on the gateway session.** Every session carried
  `customer@printobd.com` / `01700000000`, so aamarPay's risk scoring and its
  dispute records described the same fictional person on every transaction.
  `customerInfoFor` now sends a signed-in caller's real name and email; a guest
  gets an honest placeholder rather than one that looks like a real customer.
  `phone` remains a placeholder — `User` has no phone column, and aamarPay
  rejects a session without one.
- **A metric on half-finished settlements.** `sweepUnsettled` keeps a running
  `repairedTotal` and logs `payment.settlement.repaired count=… total=…`. One
  repair is an unlucky restart; a number that keeps climbing means settlement is
  routinely dying half-way, and only the cumulative figure shows the difference.
- **Payment-init failures are distinguishable.** `create` returned a 400 for
  every cause including aamarPay being down, so a client could not tell "fix this
  and resubmit" from "retry in a minute". Our own refusals are already typed
  `BadRequestException` and pass through; anything else is now a 503 that says
  the order was saved.

**Still open — decisions, not code:**

- **`updateStatuses` permits `RECEIVED → SENT`** with no `PRINTED` in between and
  `progress.state` still `CLAIMED`. Forward-only rank allows it by design.
  Whether that is wrong is a product call — it means `SENT` is not evidence that
  anything was printed. Deliberately left alone: tightening it would break any
  shop that legitimately hands over without marking `PRINTED` first.
- **`Printer.connectedUserId @unique`** — one printer per operator account, so a
  shop with two machines needs two logins. Schema-level and load-bearing in four
  services; recorded so nobody designs around it by accident.

**Still open — needs the print-client repo:**

- **CSRF and the Go client.** Auth is cookie-only, so
  `POST /print-order/update-status` and `POST /print-order/:id/progress` are
  CSRF-protected, and `getSessionIdentifier` binds the token to `accessToken` —
  so **every access-token rotation invalidates the client's CSRF token mid-run**.
  `CSRF_EXEMPT_PATHS` is an exact-match `Set`, so the parameterised progress
  route could not be exempted even if that were wanted. Confirm the client
  re-fetches `/csrf-token` on a 403; if it does not, progress reporting dies
  silently after each refresh. The durable fix is a device-token auth path —
  `DeviceIdentityService`'s docblock already names where it would hang.

---

## Verification

Typecheck clean; **1403 tests across 54 suites**, up from 1381.

New coverage:

- `payments.service.spec.ts` — session reuse and its window (#1); the sweep's two
  passes and its idle case (#2, #3).
- `print-order.service.spec.ts` — cancel's four refusals, the deadline boundary
  and the row lock (#4); `progress` in the shop payload (#7); the rank guard
  travelling into the `where`, and rollback on a zero count (#9); the paid-order
  clause on `reportProgress` (#10).
- `app-throttler.guard.spec.ts` — transaction keying, field precedence,
  form-array unwrapping, and the IP fallbacks (#8).
- `file-process.service.spec.ts` — ordered files refused, object deleted after
  the row, legacy rows with no key (#6).

Still worth doing by hand:

- aamarPay sandbox: two `payments/init` calls on one order return the same
  session; abandon a checkout and watch the sweep settle it `CANCELLED`.
- Sign in on the print client, force a token refresh, confirm the next
  `update-status` succeeds (#10, CSRF).
- Container smoke test extended to upload → order → pay → `my-printer-orders` →
  progress → `update-status`, plus a cancel that releases its files.

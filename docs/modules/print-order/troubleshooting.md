# Print-order — troubleshooting

Symptom → the file to open. Back to the [index](./README.md).

Error messages here are verbatim; the full catalogue with client-side guidance is
[`docs/error-catalog.md`](../../error-catalog.md) §4.

---

## 1. Start here

Four questions answer most order reports:

1. **Which state machine is actually wrong?** There are four
   (`FileProcess.status`, `PaymentTransaction.status`, `PrintOrder.status`,
   `PrintOrderProgress.state`) and conflating two of them has been a bug more
   than once. See [`docs/modules/print-order-lifecycle.md`](../print-order-lifecycle.md).
2. **Did the money actually settle?** `PrintOrder.status = RECEIVED` is the only
   proof. If it is `AWAITING_PAYMENT`, the problem is in payments, not here.
3. **Which identity did the request carry?** A 404 on an order that plainly
   exists is almost always a scoping answer, not a missing row.
4. **Is it stale or wrong?** A shop seeing an out-of-date queue is the cache; a
   shop seeing the *wrong* orders is a filter.

---

## 2. By symptom

### An order was created but the customer was never charged

Normal. `create` returns `201` with a `gateway_url` **before** any money moves.
The order sits in `AWAITING_PAYMENT` — unfulfillable and invisible to the shop —
until `PaymentsService.promoteOrder` (`payments.service.ts:618`) runs. Treating
the create response as "order placed" is a client bug.

### `503 The payment gateway is not reachable right now. Your order was saved; please retry payment.`

`print-order.service.ts:407`. aamarPay threw something that was not our own
`BadRequestException`. **The order row survives on purpose.** The client's
options are to retry payment (`POST /payments/init`) or `DELETE /print-order/:id`.

### `503 Pricing is not configured right now. Please try again shortly.`

`pricing.service.ts:114` — no `RateCard` has `active: true`. The server log says
so explicitly: `No active rate card — orders cannot be priced. Seed one
(prisma/seed.ts) or activate a draft.` **No order is taken**, which is the
intended behaviour: refusing an order is recoverable, charging the wrong amount
is not.

### `400 Payment amount does not match the order`

`payments.service.ts:272`. The two pricing paths disagreed. Grep the log for
`Amount drift on order #N: caller computed X, order totals Y`. Causes, in order
of likelihood: someone changed how `create` sums (it must sum the **rounded**
per-print costs, `:335`), `platformFee` handling drifted, or a `Print.cost` row
was edited by hand.

### `400 Printer N does not have enough plain paper for this order (needs A sheets, B available above its C-sheet reserve)…`

`print-order.service.ts:495`. B is `storedPlainPages − committed − threshold`,
clamped at 0. If the tray looks full:

1. Check `committed` — orders `RECEIVED`/`PRINTED`/`SENT` with
   `paperDeductedAt IS NULL` on that printer are holding their sheets. A backlog
   of paid-but-unprinted orders legitimately blocks new ones.
2. Check for orders whose paper was never deducted because a shop never marked
   them — they hold their reservation indefinitely.
3. Check `minPlainPageThreshold` (default 30).

### `400 Printer N does not have enough blue banner paper for this order (needs 1 sheet, 0 available…)`

`print-order.service.ts:509`. Almost always the rollout case:
`storedBannerPages` defaults to `0`, so **every pre-existing printer refuses
every order** until banner stock is entered through
`POST /api/printer/:id/banner-paper`. See
[`docs/changelog/2026-08-15-banner-paper-pool.md`](../../changelog/2026-08-15-banner-paper-pool.md).

### `400 Printer N is not accepting new orders right now…` / `is out of service…`

`print-order.service.ts:224`. `Printer.state` is `DRAINING` or `OFFLINE`
respectively. Change it via the printer update route; `PrinterService.update`
bumps the `printer` cache so it takes effect on the next poll rather than 60s
later (`printer.service.ts:125`).

### `400 Printer N is not currently accepting orders`

`print-order.service.ts:240`. Different error, different cause:
`connectedUserId === null` — no operator account is linked, so nobody could ever
see or fulfil the order. There is no `isActive` column; this *is* "inactive".

### The shop reprints a job it already printed

The queue cache was not invalidated. `updateStatuses` bumps at
`print-order.service.ts:1096`, **after** the commit. Check the `queue` hit rate
line and confirm Redis is reachable — `invalidate` swallows its own failures
(`cache.service.ts:237`), so a bump lost to a Redis blip is silent and the 10s
TTL is the only backstop. See [caching §3](./caching.md#3-invalidation-sites).

### The shop's queue is empty and there is definitely work

In order:

1. `Printer.state === 'OFFLINE'` → empty page by design (`:855`). `DRAINING`
   does **not** do this.
2. The orders are not `RECEIVED`. `PRINTED`/`SENT` are excluded on purpose —
   the filter used to be `{ not: 'AWAITING_PAYMENT' }` and handed the client work
   it had already done.
3. No `SUCCESS` payment. The queue requires both conditions.
4. The caller operates no printer → `404 No printer connected to this user`, not
   an empty page.

### A job just came back online but the queue stays empty

Up to 60s of `printer`-namespace staleness if `PrinterService.update` was not the
path used to change `state` (a direct SQL edit does not bump the cache). See
[caching §4](./caching.md#4-the-offline-bypass).

### `400 Order N changed while this batch was being applied; nothing was updated. Re-read the order and retry.`

`print-order.service.ts:1047`. The conditional `updateMany` matched zero rows: the
order moved under the batch, or it belongs to a different printer, or it is
already past the target rank in a way `reachableFrom` refuses. **The whole batch
rolled back.** Re-read and resubmit.

### `400 Orders cannot move backwards: 15 (SENT → RECEIVED)`

`print-order.service.ts:1018`. Working as intended. Equal ranks are allowed;
lower ranks never are. There is no admin override, and adding one would let a
fulfilled job re-enter the queue.

### `403 Orders are awaiting payment and cannot be updated: 15, 16`

`print-order.service.ts:1002`. The batch named an unpaid order. All-or-nothing:
the whole batch is refused. Filter unpaid orders out of the operator UI.

### Paper counts are wrong

| Observation | Look at |
|---|---|
| Deducted twice | the `paperDeductedAt: null` guard (`:1070`) — if someone rewrote it to key off the status transition, every retried batch subtracts again |
| Never deducted | the order never reached `PRINTED`/`SENT`, or the batch rolled back (the decrement is inside the transaction) |
| Negative | **expected and not a bug** — a machine printed on paper the backend did not know about. The placement check reads it as "no paper" |
| Off by exactly half on duplex jobs | someone conflated sides with sheets. `sheetsForPrint` (`cost.ts:344`) is sheets; pricing counts sides |
| Refill lost | `addPaper` must stay an atomic `increment` (`printer.service.ts:153`); a read-modify-write hands back sheets a concurrent decrement just consumed |

### An order has no `serialNo` but is `RECEIVED`

`assignSerial` failed and was swallowed — deliberately, the money had already
moved. Grep for `Failed to assign serial to order N` or `Counter returned no
sequence for order N`. Any later callback or reconciliation for that transaction
re-attempts both the promotion and the mint, so this often self-heals; otherwise
backfill by hand.

### Two orders share a serial

Should be impossible: the counter is one `INSERT … ON CONFLICT DO UPDATE …
RETURNING` (`order-serial.service.ts:56`) and `@@unique([printerId, serialDate,
serialSeq])` backs it. If it happened, check whether that statement was replaced
with a Prisma `upsert`.

### Serials roll over at 6 AM

`ORDER_SERIAL_TIMEZONE` is unset or wrong. Default `Asia/Dhaka`
(`src/lib/util/order-serial.ts:14`). Containers run UTC, which is exactly the bug
that function exists to avoid.

### `404 Order N not found` on a progress report

`print-order.service.ts:1139`. Four possible causes, deliberately
indistinguishable: the order does not exist; it belongs to another printer; it is
still `AWAITING_PAYMENT`; it has no `SUCCESS` payment. A distinct 403 would let a
device probe which unpaid orders exist on a printer.

### A recovered printer still shows as jammed

`attentionReason` should be cleared by any report that omits it (`:1149`). If it
is stuck, the client is sending a stale `attention_reason` rather than omitting
it — the DTO's `?.trim() || null` only clears on absent/empty.

### `403 Sign in to place an order` / `Sign in to access orders`

Neither a valid `accessToken` nor a valid guest cookie reached the server. This
is nearly always cookies not round-tripping: missing `credentials: 'include'`,
an origin outside `CORS_ORIGINS`, or a `COOKIE_DOMAIN` mismatch. The guest
cookie is minted by `GuestSessionMiddleware` on first contact with
`/print-order` (`common/guest-session.ts:53`).

### `404 PrintOrder N not found` for an order the user can see in their history

A scoping answer. Was the order placed as a guest and the browser has since got a
new `anonId`? `GuestClaimService` only rewrites rows at sign-in — a guest who
loses the cookie without ever signing in loses the order. See
[ownership-and-access §5](./ownership-and-access.md#5-the-guest-handoff).

### A customer cannot cancel and cannot pay

Check, in `cancel`'s own order (`:757`, `:763`, `:769`):

| Refusal | Meaning |
|---|---|
| `Order N has already been paid for and cannot be cancelled` | status is past `AWAITING_PAYMENT` |
| `Order N has a completed payment and cannot be cancelled` | a `SUCCESS` transaction exists even if the status lagged |
| `Order N has a payment session that is still open. Finish or abandon it, then try again.` | a `PENDING` session younger than 45 minutes (`ABANDONED_AFTER_MS`) — **wait it out** |

If the printer is `OFFLINE` and the order is paid, nobody can resolve it: no
refund path exists. That is a known, accepted dead end (schema `:837`).

### `400 One of these files was added to another order at the same moment. Refresh and try again.`

`print-order.service.ts:547`. The `P2002` race between the `alreadyPrinted`
pre-check and the transaction. Genuinely concurrent; retrying works.

### `400 Each uploaded file may appear only once in an order.` / `These files are already part of an order: 42.`

`:252` and `:297`. `Print.fileProcessId` is `@unique` — one upload backs exactly
one print, ever. The fix on the client is to upload again, or to
`DELETE` the old order to release the file.

---

## 3. What to grep in the logs

| Line | Means |
|---|---|
| `Calculated total cost: X Tk + Y Tk platform fee = Z Tk for N print(s) (unrounded U Tk, rate card #C)` | pricing ran; the rounded/unrounded pair is the drift diagnostic (`:338`) |
| `PrintOrder #N created with M print(s)` | the transaction committed (`:367`) |
| `Payment session initiated for order #N, tran_id: T` | the gateway accepted (`:385`) |
| `Failed to initiate payment for order #N: …` | order survives, request 503s (`:396`) |
| `Amount drift on order #N: caller computed X, order totals Y` | the two pricing paths disagree (`payments.service.ts:268`) |
| `Reusing live payment session T for order #N rather than opening a second one` | the double-charge guard fired (`payments.service.ts:347`) |
| `Failed to promote order N to RECEIVED: …` | swallowed; the order is paid but unfulfillable |
| `Failed to assign serial to order N: …` | swallowed; backfill needed |
| `Order N was numbered concurrently; kept the existing serial` | benign; the idempotency guard worked (`order-serial.service.ts:85`) |
| `PrintOrder #N cancelled; M file(s) released` | `:784` |
| `cache ns=queue hits=… hitRate=…% redisDown=…` | the queue cache health line, once a minute |
| `Cache invalidation failed for queue: …` | a bump was lost; the 10s TTL is the only backstop now |
| `No active rate card — orders cannot be priced.` | every order creation is 503ing |

Every response carries a `requestId` (`AllExceptionsFilter`) — that is the join
key between a user's screenshot and the log line.

---

## 4. File map for fixes

| Concern | File |
|---|---|
| Order creation, the whole validation sequence | `print-order.service.ts:192` |
| Paper availability and its messages | `print-order.service.ts:447` |
| The create transaction, frozen columns | `print-order.service.ts:555` |
| P2002 race handling | `print-order.service.ts:525` |
| What aamarPay is told about the payer | `print-order.service.ts:621` |
| Owner scoping | `print-order.service.ts:139`, `:154`, `:165` |
| Payment-field narrowing | `print-order.service.ts:59` (`PAYMENT_SUMMARY_SELECT`) |
| Cancellation and its refusals | `print-order.service.ts:727` |
| The shop queue, cache key, OFFLINE bypass | `print-order.service.ts:828` |
| The queue payload shape | `print-order.service.ts:886` |
| Status transitions, the forward-only guard | `print-order.service.ts:954`, `:85` |
| Paper decrement | `print-order.service.ts:1068` |
| Progress reports | `print-order.service.ts:1116` |
| Queue invalidation | `print-order.service.ts:123` |
| Routes, guards, the relaxed pipe | `print-order.controller.ts` |
| Price formula, page ranges, duplex rule | `src/lib/cost.ts` |
| Rate card resolution | `src/printing/pricing/pricing.service.ts:104` |
| Serial minting | `src/printing/print-order/order-serial.service.ts` |
| Local-day arithmetic | `src/lib/util/order-serial.ts` |
| Promotion to RECEIVED, serial trigger | `src/payments/payments.service.ts:618` |
| Amount of record | `src/payments/payments.service.ts:169` |
| Printer identity, `device_id` rules | `src/devices/device-identity.service.ts` |
| Paper refills | `src/printer/printer.service.ts:149`, `:167` |
| Cache mechanics | `src/lib/cache/cache.service.ts` |
| Line-item reads | `src/printing/print/print.service.ts` |

---

Next: [testing.md](./testing.md) · back to the [index](./README.md).

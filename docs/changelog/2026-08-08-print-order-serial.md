# Print order serial numbers (`DD-XXX`)

**Shipped:** 2026-08-08 · **Branch:** `dev` · **Migration:** `20260808000000_print_order_serial`

Every paid print order now carries a short, human-callable number — `08-104` — that a
counter operator can shout across a shop. It replaces nothing; the numeric `id` is still
the key you pass to every endpoint.

Backend code: `src/printing/print-order/order-serial.service.ts`,
`src/lib/util/order-serial.ts`.

---

## The rules

| Rule | Meaning |
| --- | --- |
| Format | `DD-XXX` — zero-padded day of month, a hyphen, then the counter |
| Start | The first order of a printer's day is `100` |
| Step | `+1` per order: `08-100`, `08-101`, `08-102`, … |
| Reset | Back to `100` at local midnight, **every day** |
| Scope | **Per printer.** Printer 1 can be at `12-104` while printer 2's first order that day is `12-100` |
| Day | Computed in `Asia/Dhaka`, not UTC (see [Timezone](#timezone)) |

So the 278th order a printer takes on the 8th is `08-377`, not `08-277` — the count starts
at 100, not 0.

## What you get from the API

Three new fields on every print order object, everywhere an order is returned
(`GET /api/print-order`, `/api/print-order/my-prints`, `/api/print-order/my-printer-orders`,
`/api/print-order/:id`):

```jsonc
{
  "id": 7,
  "printerId": 1,
  "status": "RECEIVED",
  "serialNo": "08-100",                     // string | null — what you display
  "serialSeq": 100,                         // number | null — the numeric part, for sorting
  "serialDate": "2026-08-08T00:00:00.000Z", // string | null — the local day it belongs to
  // ...unchanged fields
}
```

`serialNo` is the display value. `serialSeq` and `serialDate` exist so you can sort and
group without parsing the string — don't reconstruct one from the other.

**`POST /api/print-order` does not return a serial.** That response is unchanged
(`orderId`, `paymentId`, `tranId`, `gateway_url`), because at that moment the order has no
serial yet. Read it back after payment.

## When the serial appears

The serial is minted **when the payment is verified**, at the same moment the order goes
`AWAITING_PAYMENT` → `RECEIVED`. It is not assigned at order creation, so an abandoned
checkout never consumes a number and the day's sequence has no gaps.

```
POST /print-order   →  status AWAITING_PAYMENT,  serialNo: null
   customer pays    →
gateway verified    →  status RECEIVED,          serialNo: "08-100"
```

Consequences for a client:

- **`serialNo` is nullable, always.** Any order still awaiting payment has `null`, as does
  every order created before this shipped (there was nothing to backfill). Never render a
  raw `null`, and never assume the field is present on a freshly created order.
- **Don't poll for it in the payment flow.** The order is `RECEIVED` and the serial is set
  by the time the customer is redirected back. Fetch the order once on the return page.
- If an order is `RECEIVED` but `serialNo` is `null`, allocation failed and was logged
  rather than failing the payment — the money is safe, the number needs backfilling by
  hand. Show the order id in that case, not an error.

## Displaying it

```ts
const label = order.serialNo ?? '—';
```

Two things not to do:

- **Don't assume a fixed width.** A printer that passes 999 orders in one day continues to
  `12-1000` rather than wrapping onto a number the counter already holds. Four digits is
  rare but legal. Size labels and badges to the content, not to five characters.
- **Don't treat it as unique on its own.** `08-100` recurs every month, on every printer.
  The unique key is still `id`; the serial is unique only within one printer's day. If you
  cache or key a list by it, key by `id`.

Sorting a printer's queue by arrival:

```ts
orders.sort((a, b) => (a.serialSeq ?? 0) - (b.serialSeq ?? 0)); // within one serialDate
```

Across days, sort by `serialDate` first, then `serialSeq`. The list endpoints still order
by `createdAt desc`.

## Timezone

The day boundary — both the `DD` prefix and the reset — is **`Asia/Dhaka`**, configurable
via the `ORDER_SERIAL_TIMEZONE` env var on the backend.

This matters because servers and containers run UTC: a UTC day would roll the counter over
at 6 AM Bangladesh time and stamp a 10 PM order with yesterday's date. `serialDate` is
returned as midnight UTC on the *local* calendar day (`2026-08-08T00:00:00.000Z` means
Aug 8 in Dhaka). **Do not run it through a local-time formatter** — in a browser west of
UTC it will render as the 7th. Take the date part of the ISO string, or read `DD` off
`serialNo`.

## For the print client

Nothing to change to receive serials — `GET /api/print-order/my-printer-orders` already
returns them on each order, and that endpoint only ever shows orders belonging to the
connected printer, so the numbers in that list are the ones that shop issued.

Print the serial large on any job sheet or receipt; it is the only field a customer will
say out loud. Pair it with the order `id` in small print for support lookups.

## Notes for backend work

- Allocation is a single `INSERT … ON CONFLICT DO UPDATE … RETURNING` against
  `PrintOrderSerialCounter` (one row per printer per day). Don't replace it with Prisma's
  `upsert`: that splits into a read and a write, and two payments settling in the same
  instant would both read the same `lastSeq`.
- `assignSerial` is idempotent — a gateway can deliver both a browser callback and an IPN
  for one payment, and an order that already has a serial keeps it.
- `OrderSerialService` lives in its own module because `PrintOrderService` already depends
  on `PaymentsService`; calling it from payments any other way closes a module cycle.
- To backfill an order whose allocation failed, call `assignSerial(orderId)` — it will mint
  from *today's* counter, which may not be the day the order was paid for. Check the date
  before running it.

# Print-order module

A customer's purchase: the files, the price, the printer, and the payment that
gates all of it. Source: `src/printing/print-order/`.

> **The one rule.** An order is born **`AWAITING_PAYMENT`** and nothing in this
> module may promote it. `PaymentsService.promoteOrder`
> (`src/payments/payments.service.ts:618`) is the only writer of
> `AWAITING_PAYMENT → RECEIVED`, and it runs only after a server-to-server check
> with the gateway. Orders used to be created `RECEIVED`, so a client that simply
> ignored `gateway_page_url` got a fulfillable order for free
> (`docs/hardening-plan.md` #5). Everything else in this module — the DTO enum
> that omits `AWAITING_PAYMENT`, the refusal in `updateStatuses`, the paid-order
> clause on every printer-facing read — exists to keep that rule true from a
> second and third direction.

This is an index. Each page below is self-contained; nothing important is
duplicated between them, so follow the links rather than assuming.

---

## The pages

| # | Page | Read it when |
|---|---|---|
| 1 | [architecture.md](./architecture.md) | You need the component map, the DI wiring, the module cycle it avoids, or the dead-code inventory. |
| 2 | [workflows.md](./workflows.md) | You need the step-by-step of create, pricing, payment promotion, the shop queue poll, status updates, paper decrement, progress reports, or cancel. |
| 3 | [domain-rules.md](./domain-rules.md) | You are changing an order path and need to know which invariant you might break. The "looks like a cleanup and is not" table lives here. |
| 4 | [ownership-and-access.md](./ownership-and-access.md) | Anything about `@Owner()`, `ownerFilter`, `visibleFilter`, guest vs. account vs. operator visibility, or the 404-not-403 rule. |
| 5 | [integration.md](./integration.md) | What this module consumes, what it delivers, who breaks if you change it, and which tables it owns. |
| 6 | [caching.md](./caching.md) | The `queue` namespace: keys, scope, TTL, every invalidation site, the OFFLINE bypass. |
| 7 | [troubleshooting.md](./troubleshooting.md) | Something is broken **right now**. Symptom → the file to open. |
| 8 | [testing.md](./testing.md) | You changed something and need to know what proves it still works. |
| — | [api-contract/README.md](./api-contract/README.md) | The wire contract: routes, guards, request/response shapes, error tables. |

There is no `session-and-cookies.md` analogue here: this module mints no
cookies and reads none directly. Identity arrives already resolved, through
`@Owner()` and `request.user` — see [ownership-and-access.md](./ownership-and-access.md)
and [`docs/modules/auth/session-and-cookies.md`](../auth/session-and-cookies.md).

Adjacent documents outside this folder:

- [`docs/modules/print-order-lifecycle.md`](../print-order-lifecycle.md) — the
  joined-up view across upload, money, fulfilment and machine state. Start there
  if your question spans modules. Note its §5 still describes the pre-split
  `sheetsRequired`/`storedPages` columns; [domain-rules §4](./domain-rules.md#4-paper-accounting)
  is current.
- [`docs/modules/orders/README.md`](../orders/README.md) — the earlier,
  shorter write-up of this module plus `print/`. Superseded by these pages
  where they disagree (it predates cancel, printer state, the paper pools and
  the queue cache, and it lists six routes where there are now eight).
- [`docs/modules/payments/README.md`](../payments/README.md) — the other half of
  the transaction.
- [`docs/caching.md`](../../caching.md) — the project-wide cache design.
- [`docs/error-catalog.md`](../../error-catalog.md) — every error message,
  verbatim, with client-side guidance.
- Changelogs: [serial numbers](../../changelog/2026-08-08-print-order-serial.md) ·
  [duplex odd page + paper stock](../../changelog/2026-08-12-duplex-odd-page-and-paper-stock.md) ·
  [banner paper pool](../../changelog/2026-08-15-banner-paper-pool.md) ·
  [admin order breakdown](../../changelog/2026-08-21-admin-order-breakdown.md).

---

## What the module is, in one screen

Five responsibilities:

1. **Take an order** — `POST /print-order` validates the printer, the caller's
   uploads and the shop's paper, prices every line item, writes
   `PrintOrder + Print[]` in one transaction, and opens a payment session.
2. **Show an order** — owner-scoped reads (`my-prints`, `:id`), an
   administrative cross-tenant listing, and the operator's own view.
3. **Feed the shop** — `my-printer-orders`, the 10-second poll a Go print client
   runs, served through the `queue` cache.
4. **Move an order forward** — `update-status`, bulk and all-or-nothing, and the
   exactly-once paper decrement that rides along with it.
5. **Record what the machine is doing** — `:id/progress`, a second, independent
   state axis that never touches `PrintOrder.status`.

It also owns the *abandonment* path: `DELETE /print-order/:id` releases the
uploads locked to an unpaid order (`Print.fileProcessId` is `@unique`, so
without it a failed checkout permanently burned the customer's files).

The core types:

```ts
// prisma: the fulfilment lifecycle. Forward-only.
enum PrintOrderStatus { AWAITING_PAYMENT, RECEIVED, PRINTED, SENT }

// dto/update-order-status.dto.ts:11 — what a shop may SET. Narrower on purpose.
enum PrintOrderStatus { RECEIVED, PRINTED, SENT }

// print-order.service.ts:68 — the ordering the forward-only rule is built on.
const STATUS_RANK = { AWAITING_PAYMENT: 0, RECEIVED: 1, PRINTED: 2, SENT: 3 };

// src/common/owner-context.ts:10 — who is asking.
type OwnerContext = { userId?: number | null; anonId?: string | null };
```

---

## Where to look when fixing something

The fast index. Each row points at the page that explains it and the file that
implements it.

| Symptom / task | Page | File |
|---|---|---|
| An order is created in the wrong status | [domain-rules §1](./domain-rules.md#1-the-lifecycle) | `print-order.service.ts:575` |
| An order was promoted to RECEIVED and shouldn't have been | [workflows §3](./workflows.md#3-payment-promotion-to-received) | `payments.service.ts:618` |
| A customer was charged the wrong amount | [workflows §2](./workflows.md#2-pricing) | `src/lib/cost.ts:218`, `print-order.service.ts:335` |
| `Payment amount does not match the order` | [workflows §2](./workflows.md#2-pricing) | `payments.service.ts:264` |
| A duplex job is priced or reserved wrongly | [domain-rules §5](./domain-rules.md#5-duplex-n-up-and-the-odd-last-side) | `src/lib/cost.ts:309`, `:384` |
| "Printer does not have enough paper" on a full tray | [domain-rules §4](./domain-rules.md#4-paper-accounting) | `print-order.service.ts:476` |
| Paper counts drift from reality | [workflows §6](./workflows.md#6-paper-decrement) | `print-order.service.ts:1068` |
| A banner-pool refusal on a printer that never had one | [domain-rules §4](./domain-rules.md#4-paper-accounting) | `printer.service.ts:167`, schema `Printer.storedBannerPages` |
| The shop reprints a job it already printed | [caching §3](./caching.md#3-invalidation-sites) | `print-order.service.ts:1096` |
| The shop's queue is empty and shouldn't be | [caching §4](./caching.md#4-the-offline-bypass) | `print-order.service.ts:855` |
| The queue never goes stale / hit rate is 0% | [caching §5](./caching.md#5-debugging) | `cache.service.ts:142` |
| A guest's orders vanish after sign-in | [ownership-and-access §5](./ownership-and-access.md#5-the-guest-handoff) | `common/guest-claim.service.ts` |
| A caller sees an order that isn't theirs | [ownership-and-access §2](./ownership-and-access.md#2-the-three-filters) | `print-order.service.ts:139`, `:165` |
| `403 Sign in to place an order` / `to access orders` | [ownership-and-access §3](./ownership-and-access.md#3-the-403-that-is-not-an-authorization-failure) | `print-order.service.ts:146`, `:161` |
| A 404 where you expected a 403 | [ownership-and-access §4](./ownership-and-access.md#4-404-never-403) | `print-order.service.ts:696` |
| `Orders cannot move backwards` | [domain-rules §2](./domain-rules.md#2-what-may-transition-to-what) | `print-order.service.ts:1013`, `:85` |
| `Order N changed while this batch was being applied` | [workflows §5](./workflows.md#5-status-transitions) | `print-order.service.ts:1046` |
| An order has no `serialNo` | [domain-rules §6](./domain-rules.md#6-serial-numbering) | `order-serial.service.ts:32` |
| Two orders share a serial | [domain-rules §6](./domain-rules.md#6-serial-numbering) | `order-serial.service.ts:56` |
| Serials roll over at the wrong time of day | [domain-rules §6](./domain-rules.md#6-serial-numbering) | `src/lib/util/order-serial.ts:34` |
| A customer cannot cancel or re-use their files | [workflows §8](./workflows.md#8-cancellation) | `print-order.service.ts:727` |
| A progress report 404s | [workflows §7](./workflows.md#7-device-progress-reports) | `print-order.service.ts:1123` |
| `503` on order creation | [workflows §1](./workflows.md#1-order-creation) | `print-order.service.ts:407`, `pricing.service.ts:114` |
| A new module needs order data | [integration §4](./integration.md#4-change-impact-quick-reference) | — |
| You are about to edit an order path | [domain-rules §8](./domain-rules.md#8-things-that-look-like-cleanups-and-are-not) | — |
| You changed something and need proof | [testing.md](./testing.md) | `print-order.service.spec.ts` (2009 lines) |

# Admin order breakdown — why an order cost what it cost (2026-08-21)

Adds `GET /api/print-order/:id/details` and rebuilds the admin dashboard's order
detail dialog on top of it, so an operator can see every print setting, every
page's ink coverage, the tier each printed side billed at, and the arithmetic
that produced the charge.

---

## The gap this closes

Before this, no admin-scoped route in the API could answer "why does order #15
cost 13 Tk":

- `GET /print-order` (the cross-tenant listing, `PRINT_ORDER_READ`) returns order
  rows with their `prints` and a payment summary — but no `fileProcess`. Ink
  coverage, the input that decides the rate tier every side is billed at, was not
  in it.
- `GET /print-order/:id` carries `progress` but is scoped to the owner, or to the
  operator of the printer fulfilling the order. An administrator opening someone
  else's order gets a `404` — by design, and not something to relax.
- `GET /print` (`PRINT_READ`) joins `fileProcess` but narrows it to
  `{ id, fileName, status, totalPages }` — again no coverage.
- `GET /file-process` (`FILE_PROCESS_READ`) does return `inkCoveragePct`, but only
  as an unfiltered page of the whole table; there is no way to ask it for the
  rows behind one order.
- Nothing anywhere exposed *how* a price was reached — only the final `Print.cost`.

So the frontend question "can this be done without touching the backend?" has a
straight answer: **no.** Coverage and the pricing derivation were unreachable.

## Backend

### `src/lib/cost.ts` — one pass, two outputs

`explainCostWithCoverages` is new and holds what `calculateCostWithCoverages`
used to: the same validation, the same N-up grouping, the same odd-last-duplex-side
rule. It returns a `CostBreakdown` — per-side tier, rate and pages, plus the
normalised per-page coverage pricing actually saw and which of those were
measured rather than defaulted.

`calculateCostWithCoverages` is now `explainCostWithCoverages(args).total`. This
is the point: an explanation derived by a second, parallel implementation would
drift from the charge the first time either changed, and the whole purpose of the
breakdown is to be answerable about money. Every existing pricing test therefore
also tests the breakdown.

### `PricingService.getCardById`

Resolves *one* card for `cost.ts`, as opposed to `getActiveCard`'s "whichever
card prices new orders now". A published card is immutable and every order
records the `rateCardId` that priced it, so re-deriving an old order against
today's active card would give a confident, wrong answer the moment anyone
changed the prices — which is exactly when someone asks. Returns `null` instead
of throwing: the caller is explaining a charge that already happened, and an
unexplainable one must still render.

### `PrintOrderService.findOneForAdmin`

Joins, per order: each line item's `fileProcess` (narrowed to
`{ id, jobId, fileName, status, totalPages, inkCoveragePct, createdAt, updatedAt }`
— never `fileKey`/`fileUrl`/`printableKey`, the same rule the rest of the module
follows), the order's own rate card, and a per-side breakdown per line item. Plus
order totals and the frozen paper numbers.

Two rules it holds to:

1. **The breakdown explains the price; it is not the price.** `Print.cost` is
   returned untouched, with `recomputedCost` and `matchesStoredCost` beside it.
   Where they disagree — a coverage array rewritten by a reprocess — the stored
   number still stands. Rendering the recomputed one as "the price" would make a
   display into a second, unauthoritative pricing engine.
2. **It reports what it cannot re-derive rather than throwing.**
   `explainCostWithCoverages` refuses inputs it cannot price (that refusal is
   what stops checkout charging a wrong amount), and that must not become a 500
   on a read-only admin screen. `breakdown` goes `null` and
   `breakdownUnavailableReason` says why: no `rateCardId`, a deleted upload, a
   page range that no longer selects a page.

### `PrintOrderController`

`GET :id/details`, `AuthGuard` + `RequirePermissionGuard('PRINT_ORDER_READ')`.
Deliberately a separate route from `GET :id` rather than a widening of it — the
same split as `GET /` versus `GET /my-prints`. No new permission, no migration,
no schema change.

## Frontend (`printobd-frontend`)

- `lib/print-order/types.ts` — `PrintOrderDetail`, `PrintDetail`, `CostBreakdown`,
  `PricedSide`, `PrintFileProcess`, `OrderRateCard`.
- `lib/print-order/api.ts` — `fetchPrintOrderDetail(id)`.
- `lib/print-order/queries.ts` — `usePrintOrderDetail(id)`, lazy: it fetches only
  once the dialog opens, so the table does not pull every row's coverage arrays.
- `components/print-order/print-order-detail-dialog.tsx` — rebuilt. Opens on the
  listing row (so it is never blank) and fills in: order/printer/customer facts,
  live progress, then per line item the file and its processing state, the print
  settings, a plain-language cost sentence, a *sides billed* table (pages,
  coverage used, tier, rated as, rate) and a *page by page* coverage table
  flagging unmeasured pages; then the order totals, the rate-card grid with the
  rows this order used highlighted, the frozen paper numbers, and payments.

## Tests

- `src/lib/cost.spec.ts` — a `explainCostWithCoverages` block: totals identical to
  the money function, per-side tiering, N-up page grouping, the odd duplex side
  reported as single-sided, unmeasured pages reported as unmeasured, custom
  ranges, sheets vs sides, and the same refusals.
- `src/printing/print-order/print-order.service.spec.ts` — a `findOneForAdmin`
  block: 404, per-side pricing, the order's card and not the active one, stored
  cost winning over a recomputation that disagrees, no object key in the
  `fileProcess` select, and graceful reporting for both unexplainable cases.
- `src/printing/print-order/print-order.controller.spec.ts` — the route inventory
  and an explicit assertion that the detail route is permission-gated (it sits one
  character away from the owner-scoped `GET /:id`).
- `src/access-control.spec.ts` — the new route classified in the route table.

## Not included

No schema change, no migration, no new permission, no change to any existing
response shape.

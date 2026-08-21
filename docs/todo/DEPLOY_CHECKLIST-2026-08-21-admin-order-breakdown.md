# Deploy checklist — admin order breakdown (2026-08-21)

Feature: `GET /api/print-order/:id/details` plus the rebuilt admin order detail
dialog. Full write-up:
[`docs/changelog/2026-08-21-admin-order-breakdown.md`](../changelog/2026-08-21-admin-order-breakdown.md).
Wire contract:
[`docs/modules/print-order/api-contract/README.md`](../modules/print-order/api-contract/README.md).

## What ships

**`printobd-nestjs`**

| File | Change |
|---|---|
| `src/lib/cost.ts` | New `explainCostWithCoverages` + `CostBreakdown`/`PricedSide` types. `calculateCostWithCoverages` is now a read of its `.total` — same arithmetic, no behaviour change. |
| `src/printing/pricing/pricing.service.ts` | New `getCardById(id)` — resolves the card an existing order was priced by. Returns `null` for a missing card. |
| `src/printing/print-order/print-order.service.ts` | New `findOneForAdmin(id)` + `explainPrintCost` helper + `ADMIN_FILE_PROCESS_SELECT`. |
| `src/printing/print-order/print-order.controller.ts` | New route `GET :id/details`, `AuthGuard` + `RequirePermissionGuard('PRINT_ORDER_READ')`. |
| `src/access-control.spec.ts` | New route classified. |
| specs | `cost.spec.ts`, `print-order.service.spec.ts`, `print-order.controller.spec.ts`. |
| docs | New changelog; `api-contract/README.md`, `architecture.md`, `ownership-and-access.md` updated. |

**`printobd-frontend`**

| File | Change |
|---|---|
| `lib/print-order/types.ts` | `PrintOrderDetail`, `PrintDetail`, `CostBreakdown`, `PricedSide`, `PrintFileProcess`, `OrderRateCard`, `tierFor`. |
| `lib/print-order/api.ts` | `fetchPrintOrderDetail(id)`. |
| `lib/print-order/queries.ts` | `usePrintOrderDetail(id)` — lazy, enabled only while the dialog is open. |
| `lib/api/queryKeys.ts` | `printOrders.detail(id)`. Prefixed under `printOrders.all`, so existing invalidations already cover it. |
| `components/print-order/print-order-detail-dialog.tsx` | Rebuilt. |

## Pre-deploy

- [x] `npx tsc --noEmit` — clean, both repos.
- [x] `npx jest` — 60 suites / 1779 tests green, including the route-inventory
      suite (`access-control.spec.ts`) that fails on any unclassified route.
- [x] `npx eslint` on the changed files — no new findings. (Both repos carry
      pre-existing `no-unsafe-*` noise; the changed regions add none.)
- [x] `npx next build` in `printobd-frontend` — exit 0.

## Deploy notes

- **No database change.** No migration, no schema edit, no seed change. Nothing to
  run against Neon, and no expand/contract sequencing to think about.
- **No new permission.** The route reuses `PRINT_ORDER_READ`, which the admin role
  already holds — nobody needs a role edit, and no permission seeding runs.
- **No existing response shape changes.** The route is additive; `GET /print-order`,
  `GET /print-order/:id`, `GET /print-order/my-printer-orders` and the print
  client's contract are all untouched.
- **Order of deploy: backend first.** The frontend dialog calls the new route as
  soon as it opens. Against an older backend the call 404s and the dialog renders
  its error line plus the summary from the listing row — degraded, not broken —
  but there is no reason to ship it that way round.

## Post-deploy verification

1. Sign in as a user holding `PRINT_ORDER_READ`, open **Dashboard → Print orders**,
   open any order's detail dialog.
2. Confirm, for a paid multi-page order:
   - each line item shows its file name, job id, page count and file status;
   - **Sides billed** lists one row per physical side with its pages, coverage,
     tier, "rated as" and rate;
   - **Ink coverage, page by page** lists every page, and pages outside a custom
     range are greyed as *not printed*;
   - the cost sentence multiplies out to the charged figure, and
     line items + platform fee equals the order total.
3. Open a **double-sided order with an odd number of sides** and confirm the last
   side reads `Single sided` with the note about the blank back.
4. Open an order placed **before dynamic pricing** (`rateCardId` null, if any
   remain) and confirm it renders with the "no rate card" explanation instead of
   erroring.
5. Confirm a user *without* `PRINT_ORDER_READ` cannot reach
   `/api/print-order/:id/details` (403) — they cannot reach the module page either.
6. Spot-check the response body for `fileKey`, `fileUrl`, `printableKey`: none of
   the three may appear. There is a unit test for this, but it costs nothing to
   look once against the real database.

## Rollback

Revert both repos. Nothing to undo in the database, and no data was written by
this feature — the route is read-only.

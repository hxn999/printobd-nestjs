# Deploy checklist — split printer paper stock into plain + blue banner pools

Branch: `main` (working tree changes, not yet on a feature branch)

## TL;DR

| Question | Answer |
|---|---|
| Database migration? | **Yes**, additive-only. `20260815010000_split_banner_paper` — already applied to the dev database (Neon `neondb`) by hand during this change; **still needs `prisma migrate deploy` on prod**. |
| New env vars? | **No.** |
| New infrastructure? | **No.** |
| Breaking API change? | **No**, additive. New response fields, new optional request fields, new endpoint. Old field names (`storedPages`, `minPageThreshold`, `sheetsRequired`) still exist in the DB (deprecated, unused) but are no longer read or written by the app, and are no longer in the DTOs. |
| Rollout gotcha | **Yes — read §2 before deploying.** Every existing printer's banner pool starts at 0 and will refuse *all* new orders until banner stock is entered, even on a printer whose plain-page tray is full. |
| Rollback | Redeploy the previous image. The migration is purely additive (new columns only, old ones untouched), so the previous release's code keeps working unmodified against the new schema — no `migrate down` needed. |

---

## 1. What changed

Printer paper accounting used to be one pool (`storedPages`, reserve
`minPageThreshold`), and every order silently pulled one extra "banner" sheet
out of that same pool (`BANNER_SHEETS` in `src/lib/cost.ts`). There was no way
to see or restrict the banner stock independently of the plain-page stock.

Now there are two independent pools per printer:

| Pool | Stock field | Reserve field | Refill endpoint |
|---|---|---|---|
| Plain pages | `storedPlainPages` | `minPlainPageThreshold` (default 30) | `POST /api/printer/:id/paper` |
| Blue banner | `storedBannerPages` | `minBannerPageThreshold` (default 0) | `POST /api/printer/:id/banner-paper` (new) |

Every order still draws exactly one banner sheet, but now from the banner
pool, checked and reserved independently of the plain-page pool at placement
(`PrintOrderService.assertPaperAvailable`) and decremented independently at
fulfilment (`PrintOrderService.updateStatuses`), in the same transaction as
before — one order, one exactly-once claim, both pools move together.

`PrintOrder.sheetsRequired` (which used to bundle "plain pages + 1 banner
sheet") is replaced by two frozen fields: `plainSheetsRequired` and
`bannerSheetsRequired`.

Full detail: [`docs/modules/printer/api-contract/README.md`](docs/modules/printer/api-contract/README.md#paper-stock),
[`docs/modules/print-order/api-contract/README.md`](docs/modules/print-order/api-contract/README.md#paper-availability).

---

## 2. Database — additive migration, but read this before deploying

`prisma/migrations/20260815010000_split_banner_paper/migration.sql`:

- Adds `Printer.storedPlainPages`, `Printer.minPlainPageThreshold`,
  `Printer.storedBannerPages`, `Printer.minBannerPageThreshold`.
- Adds `PrintOrder.plainSheetsRequired`, `PrintOrder.bannerSheetsRequired`.
- Backfills `storedPlainPages`/`minPlainPageThreshold` from the old
  `storedPages`/`minPageThreshold` columns, and `plainSheetsRequired` from the
  old `sheetsRequired` (minus the one banner sheet it used to include), so
  existing printers and in-flight orders keep their real numbers.
- Leaves `storedPages`, `minPageThreshold` and `sheetsRequired` in place,
  untouched — per `prisma/MIGRATIONS.md`'s expand/contract rule, nothing is
  renamed or dropped in the same release that stops using it. Drop them in a
  later migration.

This migration has **already been applied to the dev database** (the Neon
instance in `.env`'s `DATABASE_URL`) directly via `prisma migrate deploy`,
because `prisma migrate dev`'s shadow-database replay is currently broken by
an unrelated pre-existing issue (migration `20260714000000_aamarpay_default_gateway`
fails to replay cleanly — `PaymentTransaction` table not found in the shadow
db). That is a pre-existing problem in the migration history, not something
introduced here, and out of scope for this change.

**Before deploying to prod:** run `prisma migrate deploy` there as usual — it
has not been applied to prod yet.

**`storedBannerPages` has no prior data to backfill from and starts at `0` on
every printer.** That means every existing printer will refuse all new orders
— `assertPaperAvailable`'s banner check fails with "does not have enough blue
banner paper" — until someone loads its banner stock, **even if its plain-page
tray is already full.** This is deliberate (same posture as when `storedPages`
was introduced), but it is a real, immediate effect on every shop the moment
this deploys. **Load banner stock on every active printer via
`POST /api/printer/:id/banner-paper` (or a `PATCH` setting
`storedBannerPages`) as part of this rollout**, ideally right after the
migration and before/immediately after the new image goes live.

---

## 3. Deploy

Normal pipeline:

- **dev**: Actions → **Deploy dev** (migration already applied by hand; the
  deploy's `prisma migrate deploy` step will be a no-op there)
- **prod**: Actions → **Deploy prod** (reviewer approval) — this is where the
  migration actually needs to run

---

## 4. Verify

1. `GET /api/printer/:id` on an existing printer → confirm
   `storedPlainPages` carries over the printer's old `storedPages` value, and
   `storedBannerPages` reads `0`.
2. `POST /api/printer/:id/banner-paper { "addPages": 500 }` → `storedBannerPages`
   increases; `PATCH`-only fields (`storedPlainPages`, etc.) unaffected.
3. Place an order against a printer with `storedBannerPages: 0` →
   `400 Bad Request` naming the blue-banner shortfall, no order row created, no
   payment session opened.
4. Load banner stock, retry the same order → succeeds; response's
   `plainSheetsRequired`/`bannerSheetsRequired` match the job.
5. `POST /api/print-order/update-status` moving that order to `PRINTED` →
   confirm both `storedPlainPages` and `storedBannerPages` decrement by the
   expected amounts in one check (same printer row, one update call).
6. Re-send the same `PRINTED` status (simulating the print client's retry
   behaviour) → no further decrement (exactly-once guard on `paperDeductedAt`
   still holds, now covering both pools).

---

## 5. Tests

`npm test` — full suite passes, including new coverage for the banner pool
(placement refusal/acceptance/committed-orders cases in
`print-order.service.spec.ts`, refill behaviour in `printer.service.spec.ts`).
Typecheck (`tsc --noEmit`) is clean.

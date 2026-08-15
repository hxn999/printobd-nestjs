# Split printer paper stock into plain pages and blue banner pages

**Shipped:** 2026-08-15 · **Branch:** `main` · **Migrations:** `20260815010000_split_banner_paper`

Printer paper used to be one pool: `storedPages`, with every order silently pulling one
extra "banner" sheet out of it on top of its printed pages. There was no way to see or
restrict the banner stock on its own — a shop could run out of banners with a full tray of
plain paper and the system would report it as a generic "out of paper" refusal, or worse,
accept the order and let the banner run out on the machine.

Now a printer holds **two independent pools**: plain pages and blue banner pages, each with
its own stock, its own reserve, and its own refill endpoint. Every order still draws
exactly one banner sheet — that has not changed — but it now comes out of the banner pool,
checked and reserved separately from the plain-page pool at placement, and decremented
separately (in the same transaction) at fulfilment.

Backend code: `src/printing/print-order/print-order.service.ts` (`assertPaperAvailable`,
`updateStatuses`), `src/printer/*`, `prisma/schema.prisma`.

---

## The rules

| Rule | Meaning |
| --- | --- |
| Pools | Plain (`storedPlainPages` / `minPlainPageThreshold`) and blue banner (`storedBannerPages` / `minBannerPageThreshold`), fully independent |
| Banner cost | **1 sheet per order**, fixed — same as before, just drawn from its own pool now |
| Order | Plain check runs first; an order short on both pools is refused for being short on plain paper |
| Reserve | Inclusive on both pools — landing exactly on the threshold is accepted |
| Committed | Paid-but-unprinted orders hold sheets from **both** pools; new orders cannot claim them |
| Unpaid | `AWAITING_PAYMENT` orders hold nothing in either pool |
| Deducted | Once, on `→ PRINTED` or `→ SENT` — both pools decrement together, in the same transaction, guarded by the same exactly-once claim as before |
| Negative | Allowed on both pools, same reasoning as before: a machine that printed on paper we didn't know about is a real state |

The arithmetic, in full:

```
plainSheetsRequired  = Σ sheetsForPrint(print)
bannerSheetsRequired = 1

plainAvailable  = printer.storedPlainPages  − Σ plainSheetsRequired  of committed, undeducted orders
bannerAvailable = printer.storedBannerPages − Σ bannerSheetsRequired of committed, undeducted orders

accepted  ⟺  plainAvailable  − plainSheetsRequired  >= printer.minPlainPageThreshold
         AND bannerAvailable − bannerSheetsRequired >= printer.minBannerPageThreshold
```

> **Every existing printer stops accepting orders when this deploys, even with a full plain
> tray.** `storedBannerPages` defaults to `0` — same posture as when `storedPages` itself
> was introduced. **Loading banner stock on every active printer is a required deployment
> step**, via `POST /api/printer/:id/banner-paper` or a `PATCH`, not a follow-up. See
> `DEPLOY_CHECKLIST.md`.

---

## Re-implementing the changed contracts

Everything below is additive. No field was removed from any response, and no existing
request shape changed — the old `storedPages`/`minPageThreshold`/`sheetsRequired` columns
still exist in the database (deprecated, unused by the app) but are no longer in any DTO or
response.

### `POST /api/print-order` — the "not enough paper" `400` now names which pool

Request body: **unchanged.** The paper-shortfall refusal (still checked after pricing,
still before the payment gateway) now comes in two flavours:

```jsonc
// 400 — short on plain paper
{
  "statusCode": 400,
  "message": "Printer 3 does not have enough plain paper for this order (needs 5 sheets, 2 available above its 30-sheet reserve). Please try a smaller job or another printing point.",
  "requestId": "..."
}

// 400 — short on blue banner paper
{
  "statusCode": 400,
  "message": "Printer 3 does not have enough blue banner paper for this order (needs 1 sheet, 0 available above its 0-sheet reserve). Please choose another printing point.",
  "requestId": "..."
}
```

**What to change:** same handling as before — a printer-state failure, not a form-validation
error, don't render against a field. Now also distinguish the two messages if you want to
tell a shop "load more banners" apart from "load more paper"; the wording says which.

### Print order objects — `sheetsRequired` replaced by two fields

Returned everywhere an order is (`GET /api/print-order`, `/my-prints`,
`/my-printer-orders`, `/:id`):

```jsonc
{
  "id": 15,
  "status": "RECEIVED",
  "platformFee": 1,
  "plainSheetsRequired": 5,       // number — plain-page sheets this order consumes
  "bannerSheetsRequired": 1,      // number — always 1, the banner drawn for this order
  "paperDeductedAt": null,        // string | null — unchanged
  // ...unchanged fields
}
```

**What to change:** switch from `sheetsRequired` to `plainSheetsRequired +
bannerSheetsRequired`, or read the two separately if you want to show them apart — e.g.
"5 pages + 1 banner". The old `sheetsRequired` field is still present in the JSON (the
underlying column is deprecated but not dropped yet, see `DEPLOY_CHECKLIST.md`) and now
holds a stale, frozen number — **stop reading it.**

### `POST /api/print-order/update-status` — deducts from two trays now

Request and response: **unchanged.** Moving an order to `PRINTED` or `SENT` now subtracts
its `plainSheetsRequired` from `storedPlainPages` **and** its `bannerSheetsRequired` from
`storedBannerPages`, together, in the same transaction as before.

**What to change:** nothing in the call itself. If you cache or display either paper figure,
invalidate both after a status update, not just one.

### `POST /api/printer` and `PATCH /api/printer/:id` — field rename plus two new fields

```jsonc
{
  "name": "Front desk HP",
  "printingPointId": 1,
  "connectedUserId": 9,
  "state": "ONLINE",
  "storedPlainPages": 500,          // was `storedPages` — same meaning, same semantics
  "minPlainPageThreshold": 30,      // was `minPageThreshold`
  "storedBannerPages": 200,         // new, optional, min 0, default 0 — ABSOLUTE, sets the count
  "minBannerPageThreshold": 10      // new, optional, min 0, default 0
}
```

`storedPages`/`minPageThreshold` are **no longer accepted in the request body** — sending
them is now a `400` (`forbidNonWhitelisted`), not a silent no-op. They are still present in
the JSON *response* (deprecated column, not dropped yet) — ignore them, they are frozen and
no longer updated by anything.

**What to change:** rename any form field bound to `storedPages`/`minPageThreshold` to the
`Plain` variants, and add the two banner fields. Same absolute-vs-relative caveat as before:
these `PATCH` fields **set** the count; use the refill endpoints below for a "refilled the
tray" action.

### `POST /api/printer/:id/paper` — unchanged endpoint, new field to read

```jsonc
// POST /api/printer/3/paper
{ "addPages": 500 }
```

```jsonc
// 201 Created
{
  "id": 3,
  "storedPlainPages": 994,          // the one that now moves — was `storedPages`
  "minPlainPageThreshold": 30
  // "storedPages"/"minPageThreshold" also still present — deprecated, ignore
}
```

### `POST /api/printer/:id/banner-paper` — new endpoint

**Permission:** `PRINTER_WRITE`. Mirrors `POST /:id/paper` exactly, against the independent
banner pool. This is the button a shop needs before it can accept any order at all, on
deploy day.

```jsonc
// POST /api/printer/3/banner-paper
{ "addPages": 500 }              // integer, required, min 1, max 100000
```

```jsonc
// 201 Created — the printer, with its new count
{
  "id": 3,
  "storedBannerPages": 620,
  "minBannerPageThreshold": 10
}
```

Errors: `400` (missing/non-integer/out-of-range `addPages`), `401`, `403` (lacks
`PRINTER_WRITE`), `404` (no such printer).

---

## Where the full rules live

- Paper availability at placement — [`docs/modules/print-order/api-contract/README.md`](../modules/print-order/api-contract/README.md#paper-availability)
- The two paper pools and refill endpoints — [`docs/modules/printer/api-contract/README.md`](../modules/printer/api-contract/README.md#paper-stock)
- Rollout steps — [`DEPLOY_CHECKLIST.md`](../../DEPLOY_CHECKLIST.md)

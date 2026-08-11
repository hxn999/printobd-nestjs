# Pricing Module — API Contract

Base path: `/api/pricing` (`API_PREFIX` = `api`).

Source: `src/printing/pricing/pricing.controller.ts`, `src/printing/pricing/pricing.service.ts`, `src/lib/cost.ts`.

A **rate card** is a complete, self-contained set of print prices: twelve per-side rates (2 colours × 2 sides × 3 ink-coverage tiers), the two coverage cutoffs those tiers are defined by, and the flat platform fee charged once per order. Exactly one card is *active* at a time, and it is the one that prices every new order.

Prices used to be a constant in `src/lib/cost.ts`, so changing one meant a deploy. This module is what replaced that.

## Auth & guards, by route

| Route | Guard | Permission |
|---|---|---|
| `GET /rate-card` | `PublicAuthGuard` | — (public) |
| `GET /rate-cards` | `AuthGuard` + `RequirePermissionGuard` | `PRICING_READ` |
| `GET /rate-cards/:id` | ″ | `PRICING_READ` |
| `POST /rate-cards` | ″ | `PRICING_WRITE` |
| `PATCH /rate-cards/:id` | ″ | `PRICING_WRITE` |
| `POST /rate-cards/:id/activate` | ″ | `PRICING_WRITE` |
| `DELETE /rate-cards/:id` | ″ | `PRICING_WRITE` |

`GET /rate-card` is deliberately open: a customer is entitled to know what a print costs before they upload anything. What makes that safe is the projection behind it — the public route returns prices only, never `note` (why a price changed) or `createdById` (who changed it). The list is pinned in `src/access-control.spec.ts`, so making another pricing route public is a change someone has to make on purpose.

`PRICING_WRITE` is not an ordinary data permission. Activating a card decides what every subsequent customer is charged, which puts it closer to `RELEASE_WRITE` (deciding what code the fleet runs) than to `PRINTER_WRITE`. Grant it accordingly.

Global pipeline as everywhere else: `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })`, CSRF on non-GET, errors normalized to `{ statusCode, message, requestId }`.

## Lifecycle

```
create (draft) ──edit──> draft ──activate──> ACTIVE ──(another card activates)──> superseded
     │                     │                    │                                     │
     └──delete─────────────┘                    └───────── immutable from here ───────┘
```

- A card is born a **draft**. A draft charges nobody, can be edited freely, and can be deleted.
- **Activation** publishes it. The previously active card is stood down in the *same transaction*, so there is never a moment with two active cards and never one with none.
- Once activated, a card is **immutable forever** — including after it has been superseded. `PATCH` and `DELETE` on it return `409`. This is what keeps "why was order #123 priced at 47 Tk" answerable a month later: every `PrintOrder` records the `rateCardId` that priced it, and that card's numbers cannot be rewritten.
- To change prices, create a new draft (usually `cloneFromId` the active card), edit it, activate it.

`RateCard.active` is `true` on exactly one row and `NULL` on every other — never `false`. The column carries a plain unique index, and Postgres permits many `NULL`s but only one `true`, so two concurrent activations produce a constraint violation rather than two live price lists. The API surfaces this as a plain boolean.

## How a price is computed

For each print, per printed side:

1. The side's ink coverage (averaged across the pages placed on it under N-up) picks a **tier**: `<= tier0MaxPct` → tier 0, `<= tier1MaxPct` → tier 1, above → tier 2.
2. The rate for `(printColor, sides, tier)` is charged for that side — except for the odd last side of a double-sided job, below.
3. The per-print total is multiplied by `copies`, then rounded to a whole Taka and persisted on the `Print` row.
4. The order total is the sum of the *persisted* per-print costs, plus `platformFee` **once**.

A page the worker reported no usable coverage for is treated as 100% covered — the most expensive tier. Defaulting the other way would make a corrupt coverage array the cheapest possible input.

### The odd last side of a double-sided job

> A `DOUBLE_SIDED` job with an **odd number of physical sides** charges its **last side from the `SINGLE_SIDED` row** of the same colour.

The last sheet of an odd-length duplex job has a blank back: it went through the machine as a single-sided print, so billing it at the duplex rate charged the customer the duplex rate for a sheet that was never duplexed.

The unit is the **physical side after N-up grouping**, not `totalPages`. Under 2-up, a 6-page document is 3 sides — odd — even though the page count is even. Tier selection is unaffected: the odd side still prices from its own ink coverage, just against a different row.

```
3 pages, DOUBLE_SIDED, B_W, 1 copy
  side 1  -> B_W_DOUBLE_SIDED[tier]
  side 2  -> B_W_DOUBLE_SIDED[tier]
  side 3  -> B_W_SINGLE_SIDED[tier]   <- blank back
```

Every copy of the document has the same odd last sheet, so the rule applies once per copy.

**On the seeded card this rule changes no prices.** `prisma/seed.ts` sets the same rate for single- and double-sided (2.0 B_W, 3.0 COLOR), so the two rows are interchangeable and the total is identical either way. For the rule to have any price effect, activate a card whose `SINGLE_SIDED` rates differ from its `DOUBLE_SIDED` ones — which is the normal case, since duplexing is usually the cheaper option.

A card missing the `SINGLE_SIDED` row for the colour being priced is **refused** (`400`) rather than falling back to the duplex rate. `activate` will not publish such a card, so this is unreachable in practice; it is checked because a silent fallback would restore the overcharge with nothing to notice it.

**A price change never touches an existing order.** `Print.cost` and `PrintOrder.platformFee` are written at creation, and `PaymentsService` reprices from those persisted rows, never from the rate card. A card activated between checkout and the payment callback cannot change what that customer is asked to pay.

## Objects

### Rate card (admin shape)

```json
{
  "id": 2,
  "active": true,
  "platformFee": 1,
  "tier0MaxPct": 10,
  "tier1MaxPct": 50,
  "note": "Colour uplift for heavy coverage",
  "createdAt": "2026-08-11T06:00:00.000Z",
  "activatedAt": "2026-08-11T06:04:12.000Z",
  "createdById": 7,
  "rates": [
    { "id": 13, "rateCardId": 2, "printColor": "B_W",   "sides": "SINGLE_SIDED", "tier": 0, "rate": 2 },
    { "id": 14, "rateCardId": 2, "printColor": "B_W",   "sides": "SINGLE_SIDED", "tier": 1, "rate": 2 },
    { "id": 15, "rateCardId": 2, "printColor": "COLOR", "sides": "SINGLE_SIDED", "tier": 2, "rate": 6 }
  ]
}
```

`rate` is returned as a **number**, not the `"6.00"` string a `Decimal` column serializes to by default.

### Rate card (public shape, `GET /rate-card`)

```json
{
  "id": 2,
  "platformFee": 1,
  "tier0MaxPct": 10,
  "tier1MaxPct": 50,
  "activatedAt": "2026-08-11T06:04:12.000Z",
  "rates": [
    { "printColor": "B_W", "sides": "SINGLE_SIDED", "tier": 0, "rate": 2 }
  ]
}
```

No `note`, no `createdById`, no `active` (it *is* the active one), and the rate rows carry no ids.

---

## `GET /api/pricing/rate-card`

The prices in force right now. Public.

### Response — `200 OK`

The public shape above.

### Errors

| Status | Cause |
|---|---|
| `503` | No card is active. Orders cannot be priced either; see the note under `POST /rate-cards/:id/activate`. |

---

## `GET /api/pricing/rate-cards`

Every card, newest first — the price history.

**Permission:** `PRICING_READ`

### Query

| Field | Type | Default | Constraints |
|---|---|---|---|
| `page` | `number` | `1` | min `1` |
| `limit` | `number` | `10` | min `1`, capped at **100** server-side |

### Response — `200 OK`

```json
{
  "data": [ /* admin-shape cards */ ],
  "meta": { "total": 4, "page": 1, "limit": 10, "totalPages": 1 }
}
```

---

## `GET /api/pricing/rate-cards/:id`

One card, admin shape, with its full grid.

**Permission:** `PRICING_READ`

| Status | Cause |
|---|---|
| `404` | No such card |

---

## `POST /api/pricing/rate-cards`

Create a **draft**. A draft charges nobody — `activate` is the only route that changes what customers pay.

**Permission:** `PRICING_WRITE`

### Request body — `CreateRateCardDto`

| Field | Type | Required | Constraints |
|---|---|---|---|
| `cloneFromId` | `number` | no | id of a card to copy rates and settings from; any field below overrides the copy |
| `platformFee` | `number` | no¹ | integer, min `0` |
| `tier0MaxPct` | `number` | no¹ | integer, `1`–`98` |
| `tier1MaxPct` | `number` | no¹ | integer, `2`–`99` |
| `note` | `string` | no | max 500 chars; internal, never returned publicly |
| `rates` | `RateEntryDto[]` | no | max **12** entries; no two entries may name the same `(printColor, sides, tier)` |

¹ Required unless `cloneFromId` supplies them.

`RateEntryDto`:

| Field | Type | Required | Constraints |
|---|---|---|---|
| `printColor` | `B_W \| COLOR` | yes | |
| `sides` | `SINGLE_SIDED \| DOUBLE_SIDED` | yes | |
| `tier` | `number` | yes | `0`, `1` or `2` |
| `rate` | `number` | yes | **strictly positive**, max 2 decimal places |

A zero rate is a free print, and `src/lib/cost.ts` is written throughout on the rule that no input may price a job at 0 — hence `> 0` rather than `>= 0`.

The typical request is a clone plus one edit:

```json
{
  "cloneFromId": 1,
  "note": "Charge more for heavy colour coverage",
  "rates": [
    { "printColor": "COLOR", "sides": "SINGLE_SIDED", "tier": 2, "rate": 6 }
  ]
}
```

That produces a draft carrying the full twelve-entry grid of card #1 with exactly one price changed.

### Response — `201 Created`

The admin shape, with `active: false` and `activatedAt: null`.

### Errors

| Status | Cause |
|---|---|
| `400` | Validation failure; two entries for the same combination; no settings and no `cloneFromId` to inherit them from |
| `401` / `403` | Not signed in / lacks `PRICING_WRITE` |
| `404` | `cloneFromId` doesn't exist |

---

## `PATCH /api/pricing/rate-cards/:id`

Edit a draft.

**Permission:** `PRICING_WRITE`

### Request body — `UpdateRateCardDto`

Same fields as `CreateRateCardDto` minus `cloneFromId`, all optional.

**`rates` is a partial grid.** Entries are upserted by `(printColor, sides, tier)`; entries not named are left exactly as they were. So retuning one tier of one combination is a three-field request, not a resubmission of all twelve prices:

```json
{ "rates": [ { "printColor": "COLOR", "sides": "DOUBLE_SIDED", "tier": 1, "rate": 4.5 } ] }
```

There is no way to *delete* an entry — a card missing one cannot be activated anyway.

Settings not named are left alone rather than nulled.

### Errors

| Status | Cause |
|---|---|
| `400` | Validation failure; two entries for the same combination |
| `404` | No such card |
| `409` | The card has been activated (now or previously) and is immutable. Create a new card with `cloneFromId` instead — the message says so, with the id. |

---

## `POST /api/pricing/rate-cards/:id/activate`

Publish a card. From here on it prices every new order.

**Permission:** `PRICING_WRITE`

No request body.

### Validation, before anything is flipped

All of these are checked first, and the whole activation is refused if any fails — the failure mode on the other side is `calculateCostWithCoverages` throwing mid-checkout, or an unpriced combination reaching a customer:

1. All **twelve** `(printColor, sides, tier)` combinations are present. Missing ones are named individually in the error.
2. Every rate is `> 0`.
3. `0 < tier0MaxPct < tier1MaxPct < 100` — inverted cutoffs would make a tier unreachable.
4. `platformFee >= 0`.

### Behavior notes

- Deactivating the old card and activating the new one happen in **one transaction**, so orders are never refused for want of an active card during the switch.
- Activating a card that is already active is **idempotent**: it returns the card unchanged and does not rewrite `activatedAt`, so a retried request doesn't lose the record of when prices actually changed.
- Existing orders are untouched — see "How a price is computed" above.

### Response — `200 OK`

The admin shape, with `active: true` and `activatedAt` set.

### Errors

| Status | Cause |
|---|---|
| `400` | The card cannot price every job — the message lists each problem (missing combination, non-positive rate, bad cutoffs) |
| `404` | No such card |

---

## `DELETE /api/pricing/rate-cards/:id`

Delete a draft. Its rate rows cascade.

**Permission:** `PRICING_WRITE`

### Response — `200 OK`

```json
{ "id": 3, "deleted": true }
```

### Errors

| Status | Cause |
|---|---|
| `404` | No such card |
| `409` | The card has been activated and is immutable |

A card that priced real orders is additionally protected at the database level: `PrintOrder.rateCardId` is `ON DELETE RESTRICT`. Only drafts are deletable, and a draft has never priced anything, so this never fires in practice — it is there so that stays true.

---

## Bootstrap & operations

- `prisma/seed.ts` creates rate card #1 as the active one: platform fee 1 Tk, cutoffs 10% / 50%, B&W 2.00 Tk/side and colour 3.00 Tk/side flat across the tiers — the values that were previously compiled into `src/lib/cost.ts`.
- The seed is guarded on "is there an active card at all", **not** upserted by id. It reruns on every deploy, and an upsert would quietly reset prices someone set through this API back to the defaults. Same reasoning as `fleetControl.upsert({ update: {} })`.
- There is **no in-code fallback card**. If no card is active, `POST /api/print-order` fails with `503` and the log carries `No active rate card — orders cannot be priced`. Refusing an order is recoverable; charging a price nobody chose is not.
- The active card is read **once per order creation**, not per request, and is not cached — a single indexed row read is cheaper than reasoning about how stale a price is allowed to be across instances.

## Summary table

| Method | Path | Guard | Body | Success |
|---|---|---|---|---|
| GET | `/api/pricing/rate-card` | `PublicAuthGuard` | — | `200` |
| GET | `/api/pricing/rate-cards` | `AuthGuard` + `PRICING_READ` | — | `200` |
| GET | `/api/pricing/rate-cards/:id` | `AuthGuard` + `PRICING_READ` | — | `200` |
| POST | `/api/pricing/rate-cards` | `AuthGuard` + `PRICING_WRITE` | `CreateRateCardDto` | `201` |
| PATCH | `/api/pricing/rate-cards/:id` | `AuthGuard` + `PRICING_WRITE` | `UpdateRateCardDto` | `200` |
| POST | `/api/pricing/rate-cards/:id/activate` | `AuthGuard` + `PRICING_WRITE` | — | `200` |
| DELETE | `/api/pricing/rate-cards/:id` | `AuthGuard` + `PRICING_WRITE` | — | `200` |

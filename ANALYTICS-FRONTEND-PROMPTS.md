# Three Frontend Analytics Prompts — Zero Backend Changes

Everything below is buildable against endpoints that **already exist today**. No migration, no new route, no new permission.

---

## Shared preamble — paste this at the top of any of the three prompts

> **API contract and constraints (read carefully — these shape the whole design).**
>
> Base URL: `https://<api-host>/api`. Auth is an **httpOnly cookie**, so every request must use `credentials: 'include'`. Do not attempt to read or attach a token — you cannot see it. All routes used here are `GET`, so no CSRF token is needed.
>
> **There is no analytics endpoint.** There is no server-side aggregation, no date filtering, no `groupBy`, no `sum`. Every number on the dashboard must be computed **in the browser** from paginated raw rows. Design for this rather than fighting it.
>
> **Pagination is the only query interface.** Every listing accepts exactly two params, `?page=<n>&limit=<n>`, and nothing else. `limit` is **hard-capped server-side at 100** — asking for more silently gives you 100. Responses are:
> ```json
> { "data": [ ... ], "meta": { "total": 0, "page": 1, "limit": 100, "totalPages": 0 } }
> ```
> **All listings are sorted `createdAt` DESC.** Exploit this: to build a "last 30 days" view, page forward from page 1 and **stop as soon as you see a row older than the cutoff** — do not fetch the whole table. Use `meta.total` to show a determinate progress bar while paging.
>
> Write one reusable `fetchAllPages(path, { until })` helper that pages with `limit=100`, calls an `onProgress` callback, honours an `AbortSignal`, and short-circuits on the date predicate. Cache results in `sessionStorage` keyed by `path + cutoff` with a short TTL so switching tabs does not re-page the API. Requests must be **sequential, not parallel** — do not hammer the API with 40 concurrent pages.
>
> **Data-type gotchas that will silently corrupt your numbers:**
> - `payments[].amount` is a Postgres `Decimal` and arrives as a **string** (`"41.00"`). Parse it. Never `+` two of them as strings.
> - Currency is always `"BDT"` (Taka, `৳`). Format with `Intl.NumberFormat('en-BD')`.
> - `userId` is `null` for guest orders; `anonId` holds the guest identity instead. Exactly one of the two is set. "Unique customers" must count both, keyed separately.
> - `serialSeq` **starts at 100**, not 1. Paid orders for a printer on a given `serialDate` = `max(serialSeq) − 99`.
> - `serialDate` is a date-only field aligned to **Asia/Dhaka** local days. Do all day-bucketing in `Asia/Dhaka`, not the browser's timezone, or your daily charts will smear across midnight.
>
> **The definition of "paid" — get this right, it is the basis of every revenue number.** An order counts as paid only when **both** hold: `order.payments.some(p => p.status === 'SUCCESS')` **and** `order.status !== 'AWAITING_PAYMENT'`. Never use one without the other; the backend always checks both.
>
> **Status vocabularies** (exact strings):
> - `PrintOrder.status`: `AWAITING_PAYMENT` → `RECEIVED` → `PRINTED` → `SENT` (forward-only, ranked in that order)
> - `PaymentTransaction.status`: `INITIATED`, `PENDING`, `SUCCESS`, `FAILED`, `CANCELLED`, `INVALID`, `REFUNDED`
> - `FileProcess.status`: `PROCESSING`, `DONE`, `FAILED`
> - `Print.sides`: `SINGLE_SIDED` | `DOUBLE_SIDED` · `Print.printColor`: `B_W` | `COLOR` · `Print.printPages`: `ALL` | `CUSTOM`
>
> **What you cannot build, so do not try:** there is no `updatedAt` or status-transition timestamp on `PrintOrder`, so **time-to-print and time-to-collect are not computable** — do not fake them from `createdAt`. There are no `GET` routes on `/devices` at all, so no fleet or device-health widgets. Print progress is write-only, so no live "printing now" state.
>
> **Charts:** use one consistent library throughout. Every chart needs an explicit empty state, a loading skeleton, and an accessible fallback (a `<table>` behind a "view data" toggle). Label every axis with its unit (`৳`, orders, sides, %). Do not use a pie chart for anything with more than four slices.

---

## Prompt 1 — Executive Growth & Funnel Dashboard

**Audience:** founders. **Requires:** an admin account holding `PRINT_ORDER_READ`.

> Build an executive analytics dashboard page for PrintoBD, a campus document-printing marketplace in Bangladesh. Students upload files, pay via aamarPay, and collect prints from a campus shop.
>
> **Single data source:** `GET /api/print-order?page&limit` (requires the `PRINT_ORDER_READ` permission). Each row is:
> ```ts
> {
>   id: number
>   userId: number | null        // null for guest orders
>   anonId: string | null        // set instead, for guests
>   printerId: number
>   name: string
>   status: 'AWAITING_PAYMENT' | 'RECEIVED' | 'PRINTED' | 'SENT'
>   platformFee: number          // Taka, snapshotted per order (currently 1)
>   createdAt: string            // ISO
>   serialDate: string | null    // date-only, Asia/Dhaka; null until paid
>   serialSeq: number | null     // starts at 100
>   serialNo: string | null      // "08-100", minted only on verified payment
>   prints: Array<{
>     id: number; fileProcessId: number; name: string; copies: number
>     sides: 'SINGLE_SIDED' | 'DOUBLE_SIDED'
>     printColor: 'B_W' | 'COLOR'
>     printPages: 'ALL' | 'CUSTOM'
>     pageRange: string | null
>     pagesPerSlide: number
>     cost: number               // Taka, integer, the price of record
>   }>
>   payments: Array<{
>     id: number
>     status: 'INITIATED'|'PENDING'|'SUCCESS'|'FAILED'|'CANCELLED'|'INVALID'|'REFUNDED'
>     amount: string             // Decimal-as-string, e.g. "41.00"
>     currency: 'BDT'
>     paidAt: string | null      // set only on SUCCESS
>     createdAt: string
>   }>
> }
> ```
> Enrich the `printerId` dimension by also fetching `GET /api/printer`, `GET /api/printing-point` and `GET /api/varsity` once, and joining `Printer → PrintingPoint → Varsity` so every chart can be grouped by **campus** as well as by shop.
>
> **Global controls:** a date-range picker (presets: 7d / 30d / 90d / custom) driving the paging cutoff, and a campus filter that re-slices client-side without refetching.
>
> ### KPI row (six tiles, with sparkline and % delta vs the immediately preceding equal-length period)
> 1. **GMV** — `Σ amount` over payments with `status === 'SUCCESS'`, bucketed on `paidAt`.
> 2. **Paid orders** — count of orders meeting the paid definition.
> 3. **AOV** — GMV ÷ paid orders.
> 4. **Platform revenue** — `Σ platformFee` over paid orders.
> 5. **Take rate** — platform revenue ÷ GMV, as a percentage. **Render this one prominently and honestly**: it is currently around 2–5% (a flat ৳1 fee on a ৳20–40 order) and that fact is the point of the tile.
> 6. **Unique customers** — distinct `userId` plus distinct `anonId`, with a small "N% guest" annotation underneath.
>
> ### Charts
>
> **A. Revenue & volume over time** — combo chart, daily bars for paid-order count against a line for GMV on a right-hand axis. Bucket by `paidAt` in Asia/Dhaka. Add a 7-day moving-average line; campus printing is violently seasonal around exam weeks and the raw series is unreadable without it.
>
> **B. Conversion funnel** — horizontal funnel with absolute counts and stage-to-stage conversion percentages:
> `Orders created` → `Checkout opened` (any payment row exists) → `Paid` (a `SUCCESS` payment) → `Printed` (`status` is `PRINTED` or `SENT`) → `Collected` (`status === 'SENT'`).
> The **created → paid** step is the biggest money leak in the business, so make its drop-off number the visually loudest element on the chart.
>
> **C. Where checkouts die** — stacked bar over time of terminal payment status for orders that never got paid: `CANCELLED`, `FAILED`, `INVALID`, and still-`PENDING`. Two annotations matter:
> - `CANCELLED` mostly means *abandoned at the gateway* — the backend ages an untouched session to `CANCELLED` after **45 minutes**, so treat it as abandonment, not as a deliberate user cancel.
> - **`INVALID` is not a payment outcome, it is a data-integrity alarm** meaning a verified amount disagreed with what was owed. Any non-zero count must render in a distinct alert colour with a "needs human review" badge, never blended into the normal failure palette.
>
> **D. Campus & shop leaderboard** — sortable table with an inline bar column: campus, printing point, paid orders, GMV, AOV, take rate, unique customers, and a 14-day sparkline each. This is the table that decides where the next printer goes.
>
> **E. Order-status distribution** — a stacked horizontal bar of the current status mix. Call out `RECEIVED` orders older than 24h as an "unfulfilled backlog" count: these are customers who have **paid and not received their prints**.
>
> **F. Demand heatmap** — day-of-week × hour-of-day grid coloured by paid-order count, bucketed on `paidAt` in Asia/Dhaka. Drives shop staffing hours.
>
> ### Also include
> A "Data freshness" footer showing how many orders were scanned, the oldest `createdAt` reached, and a manual refresh button that busts the cache.

---

## Prompt 2 — Pricing & Margin Lab (the highest-value one)

**Audience:** founders / pricing decisions. **Requires:** `PRINT_READ` and `FILE_PROCESS_READ`.

> Build a pricing-analysis and what-if simulation page for PrintoBD, a campus printing marketplace. The goal is to answer one question: **are we leaving money on the table with our current rate card?**
>
> ### Background you must model exactly
>
> Pricing happens per *physical printed side*. The backend's live rate card (Taka per side) is:
> ```
>                        tier0   tier1   tier2      (ink coverage: ≤10%, ≤50%, >50%)
> B_W_SINGLE_SIDED        2.0     2.0     2.0
> B_W_DOUBLE_SIDED        2.0     2.0     2.0
> COLOR_SINGLE_SIDED      3.0     3.0     3.0
> COLOR_DOUBLE_SIDED      3.0     3.0     3.0
> PLATFORM_FEE = 1 Taka, once per order
> ```
> **The three ink-coverage tiers are fully implemented in the backend but every tier holds the same price.** The system measures per-page ink coverage on every single upload and then charges a flat rate regardless. Light documents subsidise heavy ones. Separately, `DOUBLE_SIDED` uses half the paper for identical revenue. This page exists to quantify both.
>
> The exact per-print pricing algorithm to reimplement in the browser:
> 1. Select page indices: `printPages === 'ALL'` → all pages `0..totalPages-1`; `'CUSTOM'` → parse `pageRange`, whose tokens are comma-separated and take the forms `5`, `2-7`, `3-` (to end), `-4` (from start); ends clamp to `totalPages`, and page numbers are **1-based in the string, 0-based as indices**.
> 2. Group the selected indices into consecutive chunks of `pagesPerSlide`. **Each chunk is one physical side.**
> 3. For each chunk, average the ink coverage of its member pages.
> 4. Map that average to a tier: `≤10 → 0`, `≤50 → 1`, else `2`.
> 5. Sum `rate[tier]` across chunks, then multiply by `copies`.
>
> Coverage comes from `FileProcess.inkCoveragePct`, a `number[]` of **0–1 fractions** (e.g. `0.1627`), one per page. Convert to percent with `Math.round(c * 100)`. Anything not a finite number `≥ 0` is *unknown* and must default to **100%** (the most expensive tier) — matching the backend, which deliberately fails expensive rather than cheap.
>
> ### Data assembly
> Fetch and join two admin listings on `fileProcessId`:
> - `GET /api/print?page&limit` → `{ id, printOrderId, fileProcessId, name, copies, sides, printColor, printPages, pageRange, pagesPerSlide, cost, fileProcess: { id, fileName, status, totalPages } }`
> - `GET /api/file-process?page&limit` → raw rows including `inkCoveragePct: number[]`, `totalPages`, `status`, `createdAt`, `updatedAt`
>
> **Security requirement:** the file-process rows also contain `fileKey` and `fileUrl`, which are private storage references. Strip both immediately on receipt. Never render, log, or persist them.
>
> ### Views
>
> **A. Ink-coverage histogram** — distribution of computed coverage across all *billed sides* (not pages: apply the `pagesPerSlide` chunking and averaging first). Overlay the tier boundaries at 10% and 50% as vertical rules and label each band with the share of sides falling in it. **This single chart is the whole business case**: if most sides land in tier 2 while everyone pays the tier-0 price, activating the tiers is free revenue.
>
> **B. Rate-card simulator — the centrepiece.** Render the 12 rate-card values as editable numeric inputs in a 4×3 grid, plus an editable platform fee. On every change, recompute the full historical dataset client-side and show:
> - Simulated GMV vs actual GMV, side by side, with the absolute and percentage delta.
> - A per-order distribution of price change, so you can see whether a proposed card mostly hits a few heavy users or raises everyone.
> - **A "worst affected" table**: the 20 orders whose price rises most, with their page counts and coverage. Guards against a change that quietly triples the price for thesis printing.
> - Preset buttons: *Current (flat)*, *Activate tiers (2/3/4 B&W, 3/4.5/6 colour)*, *Reset*.
> - Debounce recomputation and run it in a Web Worker if the dataset exceeds a few thousand rows — this must stay interactive.
>
> **C. Product mix** — three donuts or a small-multiple bar set: colour vs B&W (by revenue and by sides), simplex vs duplex, and `ALL` vs `CUSTOM` page ranges. Annotate the duplex share with the paper saved, since duplex is pure margin at the current card.
>
> **D. N-up abuse watch** — histogram of `pagesPerSlide` (valid range 1–16). Because `pagesPerSlide` divides the per-side charge, it is simultaneously a legitimate discount and a cost-avoidance lever. Flag orders at the high tail with a large page count.
>
> **E. Document-size profile** — histogram of `totalPages` per file, with p50/p90/p99 markers, split by colour mode. Tells you what document the pricing must actually serve.
>
> **F. Upload pipeline health** — `FileProcess` status breakdown, plus a processing-latency chart from `updatedAt − createdAt` on `DONE` rows (p50/p95 over time). This is the one genuine latency metric available anywhere in the system, so surface it properly. Also show the **orphan rate**: files that reached `DONE` but appear in no `Print` row — the purest price-elasticity signal available, because it counts users who saw the quote and walked away. Break orphan rate down by page count.

---

## Prompt 3 — Shop Operator Dashboard

**Audience:** the person running the campus print shop. **Requires:** only a normal operator login — **no admin permission at all**, which makes this the easiest of the three to ship.

> Build a self-service dashboard for a PrintoBD campus print-shop operator, showing their own shop's performance. It must work with an ordinary operator login and no elevated permissions.
>
> **Single data source:** `GET /api/print-order/my-printer-orders?page&limit`. The backend resolves the shop from the session automatically — **never send a printer id**, there is no parameter for it. This endpoint returns **only paid orders** for the caller's own printer, so every row here is already money earned; do not re-filter for payment status.
>
> Each row carries the order fields, a `payments` summary (`{ id, status, amount, currency, paidAt, createdAt }`), and `prints` with `totalPages` flattened onto each entry alongside `copies`, `sides`, `printColor`, `printPages`, `pageRange`, `pagesPerSlide` and `cost`.
>
> **Design constraint:** this is read on a phone, one-handed, standing at a counter, often on a poor mobile connection. Mobile-first, large touch targets, works at 360px wide. Page progressively and render the top KPIs from the first page of results before the rest arrives — never a full-screen spinner.
>
> ### Top of page — today
> - **Today's earnings** (`৳`), today's order count, and total sheets queued, in three large tiles. Bucket "today" by `serialDate` in **Asia/Dhaka**, not the browser timezone.
> - A **free, exact order count** worth using: `serialNo` looks like `"08-100"` and `serialSeq` starts at 100, so paid orders for a day = `max(serialSeq) − 99` for that `serialDate`. Use it to cross-check your own tally and warn if the two disagree — that mismatch means paging missed rows.
>
> ### Live work queue
> A prominent list of orders with `status === 'RECEIVED'` (paid, not yet printed), sorted oldest first, each showing its **serial number in large type** — that is the number the customer will say at the counter — plus file names, page count, copies, colour and duplex settings, and total. Highlight anything older than a few hours in red: **the customer has already paid.** Show a second, smaller `PRINTED`-but-not-`SENT` list of jobs waiting to be collected.
>
> ### Charts
>
> **A. Daily earnings, last 30 days** — bar chart on `serialDate`, with a 7-day average line and a "best day" marker.
>
> **B. Busiest hours** — day-of-week × hour heatmap on `paidAt` (Asia/Dhaka). This is a staffing decision, so label it that way in plain language.
>
> **C. Workload mix** — stacked bars over time of colour vs B&W sides and simplex vs duplex. Drives paper and toner ordering rather than curiosity.
>
> **D. Volume vs earnings** — dual-axis line of sheets printed against revenue, so a run of large cheap jobs is visibly distinguishable from a few small expensive ones.
>
> **E. Consumables forecast** — a simple projection of sheets per week from the trailing four weeks, with a plain-language line such as "at this rate you will print about 2,400 sheets next week."
>
> ### Tone
> No jargon. Say "earnings", not "GMV". Say "waiting to print", not "RECEIVED". The operator is a shopkeeper, not an analyst. Every currency figure in Taka with the `৳` symbol.

---

## Why these three, and what is deliberately absent

| Prompt | Endpoint | Permission needed | Effort |
|---|---|---|---|
| 1 — Executive growth | `/print-order` + location listings | `PRINT_ORDER_READ` | Medium |
| 2 — Pricing lab | `/print` + `/file-process` | `PRINT_READ`, `FILE_PROCESS_READ` | High (worth it) |
| 3 — Operator | `/print-order/my-printer-orders` | none — any operator | Low |

**Ship prompt 3 first.** It needs no permission grant, serves a user who is asking for it daily, and its data is pre-filtered to paid orders so the logic is simple.

**Prompt 2 is the one that changes the business.** The ink-coverage histogram plus the rate-card simulator turns a dormant, already-built pricing mechanism into a quantified decision.

Not buildable frontend-only, for the record: time-to-print and time-to-collect (no transition timestamps on `PrintOrder`), any device or fleet view (`/devices` has no `GET` routes), live print progress (write-only), and shop payout or contribution margin (not modelled anywhere in the schema). Those need the E1/E2/E3 work in `ANALYTICS.md`.

**One caveat that applies to all three:** these dashboards page through raw rows in the browser. That is entirely fine at hundreds or low thousands of orders and becomes untenable somewhere in the tens of thousands. Treat all three as the version that earns the backend aggregation work, not as the permanent architecture.

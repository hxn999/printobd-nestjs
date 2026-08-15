# PrintoBD — Analytics Master Plan

*Unconstrained. Prioritised for business growth and user-behaviour understanding, not for implementation cost.*

---

## 1. Context — and the strategic problem

PrintoBD is a campus document-printing marketplace in Bangladesh: `Varsity → PrintingPoint → Printer → Device`. A student uploads a file, a worker measures pages and per-page ink coverage, `src/lib/cost.ts` prices it, aamarPay collects, a verified payment promotes the order and mints a counter-facing serial (`08-100`), and an unattended Go client prints it at the shop.

The system is unusually well-engineered on the transactional side — idempotent payment verification, forward-only order states, per-arch signed device releases, serial minting that survives concurrent settlement. It is **completely uninstrumented on the behavioural side.**

State of play today:

- **Zero client-side events.** Not one. There is no record that anyone ever visited the site, opened the upload dialog, saw a price, or closed the tab.
- **Zero attribution.** No record of how a single customer arrived.
- **Zero product analytics.** No sessions, no funnels, no cohorts.
- **No analytics endpoints server-side either.** No `/stats`, `/metrics`, `/reports`.
- **Observability is Loki logs only**, 7-day retention, no metrics, no alerting.

### The strategic problem this creates

The business runs on a **flat ৳1 platform fee** on a ৳20–40 order — a take rate of roughly **2.5–5%**. At that margin, growth cannot come from squeezing existing orders alone; it has to come from volume, retention, and eventually a better-designed take. Every one of those requires knowing things nobody currently knows:

1. **How many people arrive and never order?** The database only contains people who got far enough to create an order. The entire top of the funnel is invisible — and in a thin-margin volume business, that is where growth lives.
2. **Is price the reason they leave?** There is circumstantial evidence — files that finish processing and never join an order — but no record of *what price was shown* when someone walked away. Price elasticity is unmeasured, which makes every pricing decision a guess.
3. **Do students come back?** Campus printing is inherently high-frequency: assignments, lab reports, thesis chapters, exam notes. Repeat rate is the entire economic case for the business, and it is not tracked.
4. **How do students find it?** Word-of-mouth inside a campus is the natural growth loop for this product. Nobody is measuring it, so nobody can amplify it.

There are also **two revenue levers already built and switched off**:

- **Ink-coverage tiers are fully implemented and inert.** `coverageTier()` buckets coverage at ≤10% / ≤50% / above, but `RATE_CARD` holds the same price in all three tiers (2.0 B&W, 3.0 colour). The system measures ink on every upload and then charges a flat rate. Light documents subsidise heavy ones.
- **Duplex is priced per side at the simplex rate.** `DOUBLE_SIDED` halves the paper cost for identical revenue.

One genuine asset worth naming, because the plan leans on it heavily: **the anonymous identity infrastructure already exists.** `GuestSessionMiddleware` issues a 256-bit `anonId` in an httpOnly cookie, and `GuestClaimService.claimForUser` already stitches guest activity onto an account at sign-in. Most companies build analytics identity resolution from scratch. Here it is already in production, correct, and battle-tested — it just needs to be *used* as the analytics identity.

---

## 2. How this plan is prioritised

Ordered by **expected effect on growth per unit of effort**, not by system area. The ordering principle:

> Instrumentation that reveals *why people don't buy* beats instrumentation that counts *what people bought*.

You already have complete records of every completed transaction. What you are missing is everything that happened before, around, and instead of one. That asymmetry drives the whole ordering.

**Tier 0 — The spine.** Nothing else in this document works without it.
**Tier 1 — Growth-critical.** Where the money currently leaks.
**Tier 2 — Scaling.** Where to expand, and what to charge.
**Tier 3 — Operations & unit economics.** Protecting what you have; the investor tier.
**Tier 4 — Advanced.** Compounding advantages once the spine is mature.

---

# TIER 0 — The Spine

*Everything downstream depends on these three. Build them first, build them properly.*

## 0.1 The event pipeline

One append-only event stream is the single highest-leverage thing in this document. Every funnel, cohort, retention curve, and experiment in the rest of the plan reads from it.

```ts
AnalyticsEvent {
  id            BigInt   @id @default(autoincrement())

  // ── Identity ────────────────────────────────────────────────
  anonId        String   // ALWAYS set — the analytics distinct_id
  userId        Int?     // set once known; backfilled on identity stitch
  sessionId     String   // 30-min inactivity window

  // ── The event ───────────────────────────────────────────────
  name          String   // from a closed, versioned taxonomy (§0.2)
  props         Json     // event-specific payload
  schemaVersion Int      @default(1)

  // ── Context ─────────────────────────────────────────────────
  occurredAt    DateTime // client clock
  receivedAt    DateTime @default(now())  // server clock — trust this one
  dayDhaka      DateTime @db.Date         // pre-bucketed Asia/Dhaka day

  path          String?
  referrer      String?
  utmSource     String?
  utmMedium     String?
  utmCampaign   String?
  deviceType    String?  // mobile | tablet | desktop
  os            String?
  browser       String?
  viewportW     Int?
  countryCode   String?

  // ── Business dimensions, denormalised on purpose ────────────
  printerId     Int?
  printingPoint Int?
  varsityId     Int?
  printOrderId  Int?

  @@index([anonId, occurredAt])
  @@index([userId, occurredAt])
  @@index([name, occurredAt])
  @@index([dayDhaka, name])
  @@index([sessionId])
}
```

**Design decisions that matter, and why:**

- **`anonId` is always present, `userId` is optional.** This inverts the usual mistake of treating logged-in users as the real users. In this product a huge share of customers are guests who may never sign in, and they are just as economically real.
- **Reuse the existing `anonId` cookie.** Do not mint a second analytics ID. `GuestSessionMiddleware` already issues one, `GuestClaimService` already stitches it. Extending that stitch to also backfill `AnalyticsEvent.userId` gives you correct cross-device identity resolution essentially for free.
- **Both clocks are recorded.** Client clocks are wrong constantly — the device fleet code already documents machines that believe it is 1970. `receivedAt` is authoritative; `occurredAt` is for ordering within a session.
- **`dayDhaka` is precomputed.** Every business question is asked in Asia/Dhaka local days (the serial counter is already aligned that way). Computing timezone conversions at query time across millions of rows is the difference between a 200ms dashboard and a 20s one.
- **Business dimensions are denormalised into the row.** Campus, shop and order are copied in at write time. Analytics queries should never join five tables to answer "orders by campus".
- **Events are immutable and append-only.** Never update, never delete. Corrections are new events.

**Ingestion:** a batched `POST /api/events` accepting an array, fire-and-forget from the client via `navigator.sendBeacon` on page-hide so exit events survive. Server enqueues to BullMQ and returns `202` immediately — **event ingestion must never be able to slow down or break a checkout**. Dedupe on a client-generated event UUID so retries are idempotent, exactly as the device log ingestion already does with `(deviceRowId, source, seq)`.

**Bot filtering at ingest**, not at query time. Otherwise every funnel is quietly wrong forever and you will not notice.

## 0.2 The event taxonomy

A closed, reviewed vocabulary. Ad-hoc event names are how analytics dies — within a year you have `checkout_start`, `checkoutStarted`, and `begin_checkout` all meaning different-ish things.

Naming rule: `object_verb_past_tense`, `snake_case`. Every event carries `printerId`/`varsityId` when known.

### Discovery & acquisition
| Event | Key props |
|---|---|
| `session_started` | `referrer`, `utm_*`, `landing_path`, `device_type`, `is_returning` |
| `page_viewed` | `path`, `title`, `time_since_session_start_ms` |
| `campus_selected` | `varsity_id`, `printing_point_id`, `selection_method` (auto/manual/search) |
| `printing_point_viewed` | `printing_point_id`, `is_accepting_orders` |

### Upload — the top of the real funnel
| Event | Key props |
|---|---|
| `upload_intent_shown` | *the file picker opened — the true funnel start* |
| `upload_started` | `file_count`, `file_ext`, `file_size_bytes`, `input_method` (click/drag/camera) |
| `upload_failed_client` | `reason` (`ext_not_allowed`, `too_large`, `network`), `file_ext`, `file_size_bytes` |
| `upload_succeeded` | `file_process_id`, `duration_ms`, `file_size_bytes` |
| `file_processing_completed` | `file_process_id`, `total_pages`, `avg_coverage_pct`, `wait_ms` |
| `file_processing_failed` | `file_process_id`, `reason` |
| `upload_quota_hit` | *ceiling reached — a frustrated power user, which is a retention risk, not just a 429* |

### Quote & configuration — **the most valuable events in this document**
| Event | Key props |
|---|---|
| `quote_viewed` | **`price_total`**, `price_per_side`, `total_pages`, `billed_sides`, `copies`, `color`, `sides`, `pages_per_slide`, `page_range_used`, `platform_fee` |
| `print_option_changed` | `option`, `from`, `to`, **`price_before`, `price_after`**, `time_on_quote_ms` |
| `page_range_edited` | `from_pages`, `to_pages`, `price_delta` |
| `copies_changed` | `from`, `to`, `price_delta` |
| `quote_abandoned` | **`price_shown`**, `time_on_quote_ms`, `options_changed_count`, `last_option_touched` |
| `file_removed_from_order` | `price_before`, `price_after` |

Why these matter more than anything else here: **`price_shown` on an abandonment is a direct observation of a customer's reservation price.** A student who lands on the quote screen at ৳86, toggles colour → B&W, then duplex, watches it fall to ৳31, and *still* leaves has told you precisely what they think printing is worth. Nothing else in this plan produces information that valuable, and the pricing tier decision in §2.2 is essentially unmakeable without it.

`print_option_changed` with before/after prices is equally rich: it is a revealed-preference log of which levers customers actually pull under price pressure.

### Checkout & payment
| Event | Key props |
|---|---|
| `checkout_started` | `print_order_id`, `amount`, `file_count`, `time_from_first_upload_ms` |
| `payment_gateway_opened` | `tran_id`, `amount` |
| `payment_returned` | `outcome` (success/fail/cancel), `time_at_gateway_ms`, `instrument` |
| `payment_succeeded` | `amount`, `instrument`, `card_type`, `attempt_number`, `serial_no` |
| `payment_failed` | `reason`, `instrument`, `attempt_number` |
| `payment_abandoned` | *derived: gateway opened, no return within 45 min* |
| `payment_retried` | `attempt_number`, `previous_failure_reason` |
| `order_cancelled_by_user` | `amount`, `time_since_created_ms`, `stage` |

`time_at_gateway_ms` deserves its own attention. A long dwell followed by an abandonment usually means the customer tried to pay and something went wrong on the gateway side — a very different problem from a fast bounce, which means sticker shock at the payment page.

### Fulfilment & collection
| Event | Key props |
|---|---|
| `order_status_viewed` | `print_order_id`, `status`, `views_so_far` |
| `order_promoted_to_received` | *server-side* |
| `order_printed` / `order_collected` | *server-side, with elapsed time* |
| `collection_notification_sent` / `_opened` | `channel` (sms/whatsapp/push/email) |
| `print_failed_at_device` | `attention_reason` |

`order_status_viewed` count per order is an underrated anxiety metric: a customer refreshing eight times is a customer who does not trust that their print is happening, which is a fixable product problem.

### Account & retention
`signup_started`, `signup_completed` (`method`: password/google, `had_prior_guest_activity`, `guest_orders_claimed`), `login_succeeded`, `login_failed` (`reason`), `guest_activity_claimed` (`orders_claimed`, `days_of_prior_activity`), `reorder_started` (`source_order_id`, `days_since_original`).

### Referral & sharing
`referral_link_generated`, `referral_link_opened` (`referrer_anon_id`), `referral_converted` (`referrer_user_id`, `days_to_convert`), `share_initiated` (`channel`).

## 0.3 Order lifecycle timestamps and event log — server side

Today `PrintOrder` has `createdAt` and nothing else. There is no `updatedAt`, no transition timestamps, and no audit table. **Time-to-print and time-to-collect — the two numbers that define service quality — are not computable at all.**

Add both a fast path and a complete path:

```prisma
// Fast path: denormalised, indexed, what dashboards read
model PrintOrder {
  updatedAt   DateTime @updatedAt
  quotedAt    DateTime?
  checkoutAt  DateTime?
  receivedAt  DateTime?   // verified payment promoted it
  printedAt   DateTime?
  sentAt      DateTime?
  @@index([status, receivedAt])
}

// Complete path: append-only, what audits and disputes read
model PrintOrderEvent {
  id           BigInt   @id @default(autoincrement())
  printOrderId Int
  fromStatus   String?
  toStatus     String
  actorType    String   // system | customer | operator | device
  actorUserId  Int?
  deviceRowId  Int?
  meta         Json     @default("{}")
  at           DateTime @default(now())
  @@index([printOrderId, at])
}
```

Written at exactly the two sites that already own these transitions: `PaymentsService.promoteOrder()` (which already guards on `status: 'AWAITING_PAYMENT'` and mints the serial in the same step) and `PrintOrderService.updateStatuses()` (already bulk, forward-only and idempotent at equal rank — guard the timestamp write on an actual rank increase so an idempotent repeat does not move it).

The same treatment applies to `PrintOrderProgress`, which currently **overwrites** its state on every device report. The history is destroyed as it is created. Append a `PrintOrderProgressEvent` so that `NEEDS_ATTENTION → PRINTING` recoveries, jam frequency, and per-job print duration become measurable.

## 0.4 Persisted billable units

`calculateCostWithCoverages` computes billed sides, sheets, and coverage tiers, then discards all of it and returns a single number. Recovering volume today means re-running the page-range and chunking logic inside a report query.

Change the return to a breakdown and persist it on `Print`: `billedSides`, `sheets`, `coverageTier0/1/2`, `avgCoveragePct`, and a snapshot of the rate card version used.

**Do not change the returned `cost`.** It is the price of record that `PaymentsService.resolveOrderAmount` re-derives against; any drift refuses the payment session. Add a unit test pinning `cost` to its current values across page ranges, N-up, and the unknown-coverage default of 100%.

This unlocks: true sheet volume, ink-coverage distribution, COGS, capacity planning, and the tier decision in §2.2.

## 0.5 Identity resolution and the session model

- **`anonId` is the primary key of behaviour.** Everything attaches to it first.
- **On sign-in, stitch.** Extend `GuestClaimService.claimForUser` to backfill `userId` onto all historical `AnalyticsEvent` rows for that `anonId`. Without this, every new signup looks like a brand-new user with no history, and every activation funnel is wrong.
- **Keep the anon→user mapping many-to-one and permanent** in an `IdentityLink` table. One person has many devices and browsers; each has its own `anonId`.
- **Sessions**: 30 minutes of inactivity, or a UTM change, starts a new one. Compute server-side at ingest, never trust a client-supplied session id.
- **Deleting an account must cascade to events** (§6). Build this on day one; retrofitting deletion into an append-only store is miserable.

---

# TIER 1 — Growth-Critical

## 1.1 The full-funnel conversion model

The single most important analytical artifact in the business. Today you can see the bottom four stages. After Tier 0 you can see all nine.

```
                                                          currently
  1. Visited                                              ← INVISIBLE
  2. Selected a campus / printing point                   ← INVISIBLE
  3. Opened the file picker                               ← INVISIBLE
  4. Uploaded a file                                      ← partial (only successes)
  5. File processed successfully                          ← visible
  6. SAW A PRICE  ← the decision moment                   ← INVISIBLE
  7. Started checkout (order created)                     ← visible
  8. Opened the payment gateway                           ← visible
  9. Paid                                                 ← visible
 10. Collected                                            ← visible
```

Stage 6 is the pivot of the entire business and is currently a blind spot.

**Instrument every funnel with:**
- Absolute counts and stage-to-stage conversion.
- **Median time between stages** — a stage people pass through slowly is a stage that is confusing them.
- Segmentation by device type (students are overwhelmingly on phones — desktop-tuned flows quietly fail), campus, new vs returning, guest vs account, hour of day, and **price band**.
- Reverse paths: what people did *instead* of converting.

**Price-band funnel segmentation is the highest-value cut available.** Split stage 6→7 conversion by the quoted amount in bands (৳0–20, 20–40, 40–80, 80–150, 150+). The shape of that curve *is* your demand curve, and it makes every pricing decision in §2.2 empirical instead of speculative.

## 1.2 Price sensitivity and the abandonment autopsy

Once `quote_viewed` and `quote_abandoned` both carry `price_shown`, the following become directly measurable:

| Metric | What it decides |
|---|---|
| Conversion by price band | The demand curve. Where the cliff is |
| **Abandonment price distribution** vs conversion price distribution | Where the psychological ceiling sits |
| Median `time_on_quote_ms`, converted vs abandoned | Whether hesitation predicts loss |
| **Option-change sequences before abandoning** | Which levers customers reach for under price pressure |
| Colour → B&W downgrade rate, and its conversion lift | Whether colour is priced past its value |
| Simplex → duplex switch rate | Whether duplex needs promoting (it is pure margin) |
| Page-range narrowing before abandonment | Customers self-rationing, i.e. real price pain |
| Copies reduced before checkout | Same signal, stronger |
| Abandon rate vs document size | Whether long documents need volume pricing |
| **Orphan-file rate** — processed, never ordered — by page count and colour | Price elasticity, measurable *today* without any new instrumentation |

The autopsy that matters most: **of everyone who saw a price and left, what was the price distribution, and what did they touch first?** That one query, segmented by campus, is worth more to pricing strategy than any amount of aggregate revenue reporting.

## 1.3 Retention and cohorts

Campus printing is naturally high-frequency — assignments, lab reports, thesis chapters, exam weeks. **Retention is the entire economic case for the business**, and it is not measured at all today.

- **Weekly and monthly cohort retention triangles**, keyed on first *paid* order, sliced by campus and by acquisition source. Campus is the important cut: a campus with strong retention deserves more investment than a campus with more signups but weaker return.
- **Semester-aware cohorts.** Standard 30/60/90-day windows are misleading for a business whose demand collapses between terms. Define a `semester_week` dimension and analyse against it; a cohort that looks churned in July may simply be on holiday.
- **Activation**: signup or first visit → first paid order. Median time, and the completion rate. Find the *activation event* that most predicts long-term retention (likely "second order within 14 days") and then optimise relentlessly for that one number.
- **Frequency distribution**: orders per student per semester. Report the histogram, not the mean — this distribution is almost certainly extremely long-tailed, and the mean will describe nobody.
- **Guest → account conversion**, and whether accounts actually retain better. If they do not, the signup prompt is friction with no payoff and should be removed or moved later.
- **Resurrection**: dormant students returning at the start of a new term. Distinguish genuine churn from seasonal dormancy or you will vastly overstate churn every summer.
- **Churn prediction signals**: an order that failed, a long fulfilment wait, a jam during their job, a payment failure, an unusually high price. Quantify how much each of these costs in subsequent orders — **that number is the actual business case for fixing operational problems**, and it is the only way to argue for reliability work in revenue terms.

## 1.4 Acquisition and the referral loop

Word of mouth inside a dense campus is the natural growth engine for this product, and it is entirely unmeasured.

- Attribution on every session and first-touch attribution persisted on the customer record: UTM, referrer, landing page, campus.
- **CAC by channel** where spend exists, against retention-adjusted LTV by the same channel. Cheap traffic that never returns is more expensive than it looks.
- **Referral coefficient (k-factor) per campus.** Campus adoption is a percolation problem: below a threshold, growth stalls; above it, it becomes self-sustaining. Finding that threshold in your best-performing campus tells you the *minimum viable seeding effort* for the next one — which is the single most valuable number for the expansion playbook.
- **Time-to-second-user in a new campus.** The best available early indicator of whether a launch is working.
- **Campus penetration**: active students ÷ estimated enrolment. Reveals whether growth should be more campuses or deeper penetration of existing ones.
- Explicit referral instrumentation: shareable links, `referral_converted`, and per-referrer counts. If organic word of mouth is already strong, formalising it is the cheapest growth lever available.

## 1.5 Behavioural depth

Beyond funnels — how people actually use the thing.

- **Session recordings and heatmaps on the quote and upload screens only.** Not site-wide: sample it, exclude anything with a filename or an amount visible, and mask aggressively.
- **Rage clicks, dead clicks, and error-triggered rage.** The fastest route to the top ten UX defects.
- **Form friction on upload**: how often the picker opens without a file being chosen, retry rates, drag vs click.
- **Mobile vs desktop everything.** Assume mobile-dominant and verify. A desktop-tuned quote screen that fails on a 360px viewport would be invisible in aggregate revenue and fatal to conversion.
- **Web performance tied to conversion**: LCP, INP, CLS on the upload and quote screens, correlated with drop-off. Slow upload feedback on a poor mobile connection is a plausible major leak, and the file-processing wait (`file_processing_completed.wait_ms`) is a genuinely risky moment where the user is staring at a spinner.
- **Multi-file behaviour**: how many files per order, and whether people batch or return repeatedly.
- **Re-upload of the same document** (filename + size heuristic) — a strong signal of either a failed first attempt or a confusing flow.
- **Anxiety metric**: `order_status_viewed` count per order between payment and collection. High counts mean the customer does not believe it is happening. Fixing that with a notification is cheap and directly improves repeat rate.

---

# TIER 2 — Scaling

## 2.1 Campus expansion intelligence

A repeatable, evidence-based expansion playbook rather than intuition.

- **Campus scorecard**: penetration, weekly active students, orders per active student, GMV, retention by cohort, referral coefficient, contribution margin, shop reliability, average fulfilment time.
- **Launch-curve benchmarking.** Overlay every campus's first 12 weeks normalised to launch day. New launches can then be judged against the historical envelope in week 3 instead of week 30.
- **Leading indicators of a healthy launch**, derived from your best campus: week-1 unique uploaders, time-to-second-user, week-2 repeat rate. These become the go/no-go checkpoints.
- **Saturation detection**: where is growth flattening because the campus is genuinely full, versus because something is broken? Penetration against orders-per-student separates the two.
- **Pre-launch demand sensing**: capture campus-selection attempts and failed lookups for campuses that do not exist yet. That queue is a ranked, self-generating expansion backlog.
- **Supply-side capacity**: sheets per printer per day against practical capacity, queue depth at peak hour, and the utilisation threshold at which a second printer pays for itself.

## 2.2 Pricing intelligence and the dormant tiers

- **Ink-coverage distribution across billed sides** (needs §0.4). If most sides land in tier 2 while everyone pays the tier-0 price, activating the existing tier mechanism is close to free revenue. This is the decision the whole pricing programme hangs on.
- **Duplex adoption and its margin effect.** Duplex halves paper cost at identical revenue. If adoption is low, promoting it in the UI is a pure margin win with a *better* customer price — the rare change good for both sides.
- **N-up (`pagesPerSlide`) distribution.** It divides the per-side charge, so it is both a legitimate discount and a cost-avoidance surface. Watch the tail near the cap of 16.
- **Take-rate modelling.** At ~2.5–5%, the flat ৳1 fee is regressive: proportionally punishing on small orders, negligible on large ones. Model percentage, hybrid, and banded structures against historical orders and against the demand curve from §1.1.
- **Elasticity by segment.** Price sensitivity almost certainly differs between a 4-page assignment and a 120-page thesis, and between campuses. Segment-specific pricing is only safe with segment-specific elasticity.
- **Willingness-to-pay for speed.** Instrument whether anyone would pay for priority printing before building it.
- **Volume and subscription modelling.** `PaymentKind.SUBSCRIPTION` already exists in the enum and is hard-refused in code. Model a semester print-pass against actual per-student frequency distributions before writing any of it.

## 2.3 Experimentation platform

Once traffic supports it, this is what converts insight into compounding growth.

- Deterministic bucketing on `anonId` (hash-based, stable across sessions and devices via `IdentityLink`), server-side assignment, exposure logged as an event.
- **Guardrail metrics on every experiment**, not just the target metric: revenue per visitor, error rate, fulfilment time, and support contacts.
- Sequential testing so tests can stop early without inflating false positives — important at modest traffic.
- **Campus-level switchback tests** for anything with marketplace spillover (pricing, shop-facing changes), since randomising individuals within a shop contaminates both arms.
- The first three experiments worth running, in order: **(1)** price presentation on the quote screen — total-first vs per-page-first; **(2)** duplex defaulted on; **(3)** guest checkout prominence vs signup prompt.

---

# TIER 3 — Operations & Unit Economics

## 3.1 The shop payout model — the missing half of the P&L

Nothing in the schema records what a shop is owed or paid. `PLATFORM_FEE = 1` is the only margin modelled anywhere. **Contribution margin, campus-level unit economics, and device payback are therefore all unanswerable today** — which means the expansion decisions in §2.1 currently rest on revenue alone, with no view of cost.

Minimum viable model:
- `PrintingPointRate` with `effectiveFrom`, so historical orders reprice correctly against the rate that was actually in force.
- `ShopLedgerEntry { printerId, printOrderId, billedSides, grossAmount, shopShare, platformShare, periodKey, settledAt? }`, written once at `RECEIVED`, snapshotting the rate — the same discipline `PrintOrder.platformFee` already follows.

Once it exists: true take rate, contribution margin per campus, payback period per deployed device, and defensible unit-economics reporting.

## 3.2 Fulfilment quality

Requires the lifecycle timestamps from §0.3.

- **Time-to-print and time-to-collect**, p50/p90/p99, by shop and by hour. Publish an internal SLA and track breaches.
- **Paid-not-printed backlog** — orders `RECEIVED` beyond a threshold. The customer has already paid; this is the most damaging state in the system.
- Jam and attention frequency by `attentionReason`, per printer. `OUT_OF_PAPER` frequency is also a consumables-reordering signal for the shop.
- Reprint and failure rate per device.
- **The retention cost of a bad experience.** Quantify subsequent order rate for customers who hit a failure versus a matched control. This converts reliability from an engineering preference into a revenue number.

## 3.3 Money-at-risk alerting

Five states named in the lifecycle documentation require a human, and today nothing watches for any of them. All are queryable with the schema as it stands:

1. `PaymentTransaction.status = 'INVALID'` — a verified amount disagreed with what was owed. A data-integrity alarm, not a payment outcome.
2. A dead job in the `payment-verification` failed set (`removeOnFail: false`, so they persist — the queue lives in the API process, not the worker).
3. `PENDING` with `meta.verification.attempts` climbing.
4. `status = 'RECEIVED'` with `serialNo IS NULL` — paid, promoted, never numbered.
5. `RECEIVED` with `progress.state = 'FAILED'` — **paid, not printed, device stopped trying.** The highest-severity silent failure in the system.

Plus: device offline beyond `2 × FleetControl.checkIntervalS` (900s default), `Printer.connectedUserId IS NULL` (a shop that is silently rejecting every order with "not currently accepting orders"), `swap_failed`/`start_failed` update results, distinct devices pinning a version approaching `PIN_HALT_THRESHOLD = 3`, and `FileProcess` stuck in `PROCESSING`.

**Business-metric anomaly detection** belongs here too: a sudden collapse in the created→paid ratio is a gateway outage, and it will show up in this ratio long before anyone reports it.

## 3.4 Fleet and infrastructure

There is not a single `GET` route on `/devices` — the inventory every check-in painstakingly records is reachable only by direct SQL, and `RELEASE_READ` is seeded but guards nothing. Build the fleet read API: version distribution, check-in health, update success rate by version and architecture, rollback and pin rates, disk headroom.

Also: **`DeviceLogEvent` has no retention sweep and grows without bound.** The `@@index([level, receivedAt])` exists specifically to make one cheap. Track table growth before it becomes an incident — and note the deployment is a 2 GB host with Redis capped at 256 MB, so headroom is genuinely tight.

---

# TIER 4 — Advanced

- **Predictive LTV** by acquisition source and campus, so acquisition spend can be set against retention-adjusted value rather than first-order revenue.
- **Churn-risk scoring** with automated intervention, trained on the signals from §1.3.
- **Demand forecasting** with explicit academic-calendar features — exam periods, submission deadlines, term boundaries. Drives paper and toner pre-positioning and shop staffing, and turns exam-week spikes from a crisis into a plan.
- **Dynamic and off-peak pricing** to flatten peak load, once elasticity is properly measured.
- **Anomaly detection on every core metric**, seasonally decomposed so exam weeks do not fire alarms every term.
- **Fraud and abuse analytics**: quota-evasion patterns, N-up gaming, anomalous coverage, payment risk signals (`riskLevel`/`riskTitle` are already captured and entirely unused).
- **Document-type intelligence** (privacy-safe, aggregate only): lecture notes vs assignments vs thesis chapters, which drives templates, presets, and possibly a lecture-notes marketplace.
- **A semantic metrics layer** — every metric defined exactly once, in code, consumed by every dashboard, so no two dashboards can disagree about what "active user" means.
- **Reverse ETL** back into product and messaging: churn-risk lists, high-value segments, campus launch triggers.

---

# 4. The metric tree

## North star

> **Weekly Billed Sides** — total physical sides printed and paid for, per week.

It is the honest unit of value delivered. It survives pricing changes (unlike GMV), it cannot be inflated by fee increases, it aggregates cleanly across campuses, and it moves only when the business genuinely serves more printing.

Paired with one health metric so growth is never bought at the cost of quality:

> **W4 Retention of new students** — share of students placing a first paid order who place another within four weeks.

## Supporting tree

```
Weekly Billed Sides
├── Active Students (weekly)
│   ├── New students          ← acquisition: sessions × visit→first-order conversion
│   ├── Retained students     ← retention: W1/W4/semester curves
│   └── Resurrected students  ← seasonal reactivation
├── Orders per Active Student
│   ├── Visit → quote conversion
│   ├── Quote → paid conversion    ← the biggest leak
│   └── Reorder rate
└── Sides per Order
    ├── Pages per document
    ├── Copies
    └── Duplex & N-up mix          ← also the margin levers

Revenue = Billed Sides × Price per Side + Orders × Platform Fee
Contribution = Revenue − Shop Payout − Payment Fees − Infrastructure   [needs §3.1]
```

## Canonical definitions — write these down once, enforce them everywhere

| Term | Definition |
|---|---|
| **Paid order** | `payments.some(status === 'SUCCESS')` **and** `status !== 'AWAITING_PAYMENT'`. Both conditions. The backend always checks both; analytics must too |
| **Customer** | A resolved identity: `userId` if known, else `anonId`. Never count the same person twice across the guest/account boundary |
| **Active student (weekly)** | ≥1 paid order in the Asia/Dhaka week |
| **Billed side** | One physical printed side, after `pagesPerSlide` chunking, × copies |
| **Day** | Asia/Dhaka calendar day, matching `serialDate` |
| **Session** | 30 minutes of inactivity, or a UTM change |
| **New student** | First *paid* order in the period — not first visit, not signup |
| **GMV** | `Σ amount` where `status = 'SUCCESS'`, bucketed on `paidAt` |
| **Take rate** | `Σ platformFee ÷ GMV` |

The failure mode this table prevents is mundane and universal: two dashboards disagree, trust in all dashboards collapses, and the analytics investment is written off. Define once, enforce in a shared layer.

---

# 5. Architecture

**Build the event table in Postgres first.** Given the deployment reality — a 2 GB host, Redis capped at 256 MB — a partitioned Postgres table serves millions of events perfectly well and costs nothing new to operate.

- Partition `AnalyticsEvent` monthly on `receivedAt` from day one. Retrofitting partitioning onto a large table is painful; doing it upfront is trivial.
- Nightly rollups into `DailyMetric` and `DailyPrinterMetric` tables so no dashboard query ever touches raw events. Backfillable at any time.
- Redis for real-time counters (today's orders, live queue depth) — bounded keys only, given the memory ceiling.
- **Sanity check to build in from the start**: cross-foot rolled-up daily paid orders against `PrintOrderSerialCounter.lastSeq − 99` for the same `(printerId, serialDate)`. That counter is an independent witness computed by a completely different code path, and it will catch pipeline bugs nothing else would.

**Add a product-analytics tool for behavioural work.** Funnels, retention triangles, session recordings, and heatmaps are solved problems and rebuilding them is a poor use of the team. PostHog is the natural fit (open-source, generous free tier, self-hostable later). Send it the same event stream. The Postgres table remains the source of truth for anything financial — **never let a third-party tool be the authority on money**.

**Only move to ClickHouse or BigQuery when Postgres genuinely hurts** — realistically tens of millions of events. Not before.

**Dashboards**: Metabase or Grafana over the rollup tables for internal use; purpose-built React views for the operator-facing shop dashboard, since operators need a product, not a BI tool.

**Non-negotiable**: event ingestion is asynchronous and failure-isolated. A full queue, a slow consumer, or a downed analytics service must never affect an upload, a quote, or a payment. Enqueue and return `202`; that is the whole contract.

---

# 6. Privacy and governance

Student data, in Bangladesh, with documents attached. Get this right early — it is far cheaper than retrofitting.

- **Never log document content, filenames, or file keys into events.** `GET /api/file-process` is the only endpoint that returns `fileKey`/`fileUrl`; those must never reach an analytics store. Use ids and derived attributes (page count, coverage, size band) only.
- **Never send PII to third-party analytics.** Hashed ids only. Email, name and avatar stay in Postgres.
- Cookie consent for non-essential tracking, with analytics degrading gracefully when declined — server-side events remain available and cover the financial funnel completely.
- Account deletion cascades to events. Build the deletion path with the ingestion path.
- Session recordings: sampled, masked by default, quote and upload screens only, short retention.
- Documented retention: raw events 12–24 months, rollups indefinitely, recordings 30 days, device logs swept on a schedule (see §3.4).
- Access control: analytics behind a dedicated permission, reusing the existing RBAC pattern. Operator-facing views scope to the caller's own printer via `Printer.connectedUserId` off the JWT — **never** accept a `printerId` from the client, exactly as the devices module already does.

---

# 7. Roadmap

### Phase 1 — Spine (weeks 1–4)
Event table, ingestion pipeline, client SDK, event taxonomy v1, identity stitching through `GuestClaimService`. Order lifecycle timestamps and the order event log. Persisted billable units. The five money-at-risk alerts, which need no new instrumentation and should not wait.

**Exit criterion:** you can answer "how many people saw a price today and did not buy, and what prices were they shown?"

### Phase 2 — Funnel & pricing visibility (weeks 5–8)
Full funnel dashboard with price-band segmentation. Quote-abandonment autopsy. Ink-coverage distribution and the rate-card simulator. Cohort retention with semester-aware windows. Operator shop dashboard.

**Exit criterion:** you can make the ink-tier pricing decision with evidence rather than intuition.

### Phase 3 — Growth machinery (weeks 9–16)
Attribution and referral instrumentation. Campus scorecards and launch-curve benchmarking. Experimentation platform, and the first three tests. Behavioural tooling — recordings and heatmaps on the quote and upload screens. Churn signals.

**Exit criterion:** a repeatable, evidence-based campus launch playbook.

### Phase 4 — Economics & maturity (weeks 17+)
Shop payout ledger and true contribution margin. Fleet read API. Forecasting with academic-calendar features. Predictive LTV and churn scoring. Semantic metrics layer.

**Exit criterion:** campus-level unit economics defensible to an investor.

---

# 8. If you only do five things

1. **The event pipeline with `anonId` as the identity** (§0.1). Every other item on this list is downstream of it, and the identity infrastructure already exists in production.
2. **`quote_viewed` and `quote_abandoned`, both carrying the price shown** (§0.2). The cheapest instrumentation here, and the most valuable — it is a direct measurement of what customers think printing is worth.
3. **Order lifecycle timestamps** (§0.3). Two small migrations that unlock every timing and service-quality metric in the document.
4. **Cohort retention, semester-aware** (§1.3). Retention is the whole economic case for a high-frequency campus business, and it is currently unmeasured.
5. **The five money-at-risk alerts** (§3.3). Buildable today with zero schema changes. Right now, real customer money can be stuck with nobody finding out.

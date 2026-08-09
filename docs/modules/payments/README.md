# Payments module — `/api/payments/*`

The aamarPay integration and the one transition in the system that turns an
order into money. `src/payments/`.

> **The one rule.** A callback body is a **notification, not evidence**.
> `/payments/success`, `/fail`, `/cancel` and `/ipn` are four unauthenticated
> URLs that anyone can POST to with a guessed transaction id. The body says
> *which transaction to go and look at* and nothing more. Only aamarPay's own
> record, fetched server-to-server, decides an outcome
> (`docs/hardening-plan.md` #8, #9).

> **The field is `mer_txnid`.** `tran_id` is the name on the *initiate request*
> only; every aamarPay response and callback renames it. Reading `tran_id` off a
> callback body finds nothing, and the route then returns before verifying —
> which is precisely how every payment in production came to be stuck in
> `PENDING`. See `PaymentsController.extractTranId`.

See also: [Orders module](../orders/README.md) ·
[Print order lifecycle](../print-order-lifecycle.md) ·
[aamarPay integration notes](../../aamarpay-integration.md).

---

## Files

| File | Role |
|---|---|
| `payments.controller.ts` | `init` + the four callback routes. All four funnel into one method. |
| `payments.service.ts` | Pricing, session creation, the settlement state machine, reconciliation. |
| `aamarpay.provider.ts` | The two HTTP calls: `createSession` and `searchTransaction`. |
| `payment-verification.queue.ts` | Queue name, job type, retry policy (7 attempts, exponential from 60 s). |
| `payment-verification.processor.ts` | BullMQ worker, concurrency 1, runs in the **API** process. |
| `dto/initiatePaymentDto.ts` | Order id + customer contact. **No `amount`, no `currency`.** |

## What this module is allowed to trust

| Input | Trusted for | Never used for |
|---|---|---|
| `@Owner()` (verified JWT / httpOnly guest cookie) | deciding which order a session may open against | — |
| Persisted `Print.cost` + `PrintOrder.platformFee` | the charged amount | — |
| `searchTransaction()` response | status, amount, `val_id`, `bank_tran_id`, card type, risk | — |
| Callback POST body | `mer_txnid` (which row to look up); stored verbatim in `callbackPayload` as evidence | **status, amount, or any authoritative column** |
| Which callback URL was hit | what the *browser* is redirected to | anything written to the database |

There is deliberately no "apply this status" method any more.
`updatePaymentFromPayload`, `handleFailed` and `handleCancelled` are gone: they
wrote `status`, `valId`, `bankTranId` and `riskLevel` straight from an
unauthenticated POST, so `POST /payments/fail` with a known `tran_id` flipped a
real paid transaction to `FAILED` and poisoned its audit columns.

## `POST /payments/init` — opening a session

Also reached internally from `PrintOrderService.create`.

```mermaid
flowchart TD
    A["createPaymentSession({owner, printOrderId, expectedAmount?})"] --> K{kind}
    K -- "not ONE_TIME" --> KX["400 — a SUBSCRIPTION has no<br/>server-side price to recompute from"]
    K -- ONE_TIME --> R["resolveOrderAmount()"]
    R --> R1{order exists?}
    R1 -- no --> RX["404"]
    R1 -- yes --> R2{"caller owns it?<br/>userId match, or<br/>userId=null AND anonId match"}
    R2 -- no --> RX2["<b>404</b>, not 403 —<br/>a 403 confirms the order exists"]
    R2 -- yes --> R3{"status = AWAITING_PAYMENT?"}
    R3 -- no --> RX3["400 — no second session<br/>against a settled order"]
    R3 -- yes --> R4{"has line items,<br/>amount finite and > 0?"}
    R4 -- no --> RX4["400"]
    R4 -- yes --> X{"expectedAmount given<br/>and ≠ computed?"}
    X -- yes --> XX["400 — the two pricing paths<br/>have drifted; refuse both"]
    X -- no --> C["INSERT PaymentTransaction<br/>status = INITIATED, tranId = uuid (hex, upper)"]
    C --> G["aamarpay.createSession()"]
    G -- throws --> GF["status = FAILED<br/>initResponse = {error}<br/>rethrow"]
    G -- ok --> GS["status = PENDING<br/>gatewayPageUrl = payment_url"]
    GS --> Z["{payment_id, tran_id, gateway_page_url}"]

    style R2 fill:#1f6feb22,stroke:#1f6feb
    style GS fill:#1f6feb22,stroke:#1f6feb
```

`resolveOrderAmount` is the single source of truth for what an order costs:
persisted line-item costs plus the order's own `platformFee`, never a number
that arrived over the wire (`docs/hardening-plan.md` #6). Currency is a module
constant (`BDT`) — letting a caller name it would re-open the same hole in a
different unit.

## Settlement — the state machine

Every callback route and every retry converges on `settleFromGateway`.

```mermaid
flowchart TD
    START["settleFromGateway(payment, payload | null)"] --> GW{"gateway = AAMARPAY?"}
    GW -- no --> GWX["settled ✓ — 'Unsupported gateway validation'<br/>(no status written)"]
    GW -- yes --> RP{"payment.status<br/>already SUCCESS?"}
    RP -- yes --> RPX["settled ✓ — 'Already processed'<br/>payment untouched, but the order<br/>bookkeeping is re-run (idempotent)"]
    RP -- no --> V["verifyWithGateway(tranId)<br/>GET searchUrl, 10 s AbortSignal timeout"]

    V --> V1{"transport error, timeout,<br/>non-200, non-JSON,<br/>non-object, no mer_txnid?"}
    V1 -- yes --> HOLD["<b>holdUnverified</b><br/>status UNCHANGED<br/>meta.verification = {UNAVAILABLE, reason, attempts++}"]
    V1 -- no --> M{"source.mer_txnid<br/>= payment.tranId?"}
    M -- no --> INV["<b>markInvalid</b> — 'Transaction ID mismatch'"]
    M -- yes --> AF{"Number(source.amount)<br/>finite?"}
    AF -- no --> HOLD
    AF -- yes --> AD{"|verified − expected|<br/>> 1.0 Tk?"}
    AD -- yes --> INV2["<b>markInvalid</b> — amount mismatch"]
    AD -- no --> CL["classifyGatewayStatus(source)"]

    CL -- "pay_status=successful<br/>OR status_code=2" --> OK["status = SUCCESS, paidAt = now"]
    CL -- "failed" --> F["status = FAILED"]
    CL -- "cancelled / canceled" --> CA["status = CANCELLED"]
    CL -- "pending / processing" --> HOLD
    CL -- "anything unrecognised" --> HOLD
    CL -- "Not-Available / status_code=0<br/>(gateway received nothing)" --> AGE{"older than<br/>ABANDONED_AFTER_MS<br/>(45 min)?"}
    AGE -- no --> HOLD
    AGE -- yes --> CA

    OK --> ORD["promoteOrder():<br/>PrintOrder AWAITING_PAYMENT → RECEIVED<br/><i>the only writer of this transition</i>"]
    ORD --> SER["orderSerial.assignSerial()<br/>failure logged, NOT fatal"]
    RPX --> ORD

    HOLD --> Q["scheduleReconciliation(tranId)<br/>jobId = verify:tranId"]

    style HOLD fill:#d2992222,stroke:#d29922
    style OK fill:#23863622,stroke:#238636
    style ORD fill:#23863622,stroke:#238636
    style INV fill:#f8514922,stroke:#f85149
    style INV2 fill:#f8514922,stroke:#f85149
```

### The three-way answer

`settled` is the important bit of the return value, and it is not a boolean
about success:

| Result | Meaning | What is written | What happens next |
|---|---|---|---|
| `settled: true, success: true` | the gateway says paid, amount agrees | `SUCCESS`, `paidAt`, order → `RECEIVED`, serial minted | done |
| `settled: true, success: false` | the gateway gave a final negative answer, the session died unpaid, or the evidence contradicts itself | `FAILED` / `CANCELLED` / `INVALID` | done |
| `settled: false` | **we do not know** | nothing that matters — only `meta.verification` and the evidence blobs | queued for retry; `reconcile()` throws so BullMQ backs off |

`UNAVAILABLE` is not "not paid". The old code collapsed the two with
`source = verified || payload`, so a single gateway timeout turned an
attacker's POST into proof of payment. `PENDING` and `UNKNOWN` are likewise not
`FAILED`: the old `let finalStatus = 'FAILED'` default silently killed payments
that were still in flight.

### `NOT_ATTEMPTED` and the abandonment deadline

aamarPay reports a transaction it holds but has received no money for as
`pay_status: "Not-Available"`, `status_code: "0"`,
`status_title: "Payment Not Yet Received"` — and **a cancelled or abandoned
checkout stays in that state permanently**, because from the gateway's side
nothing was ever processed. There is no "cancelled" spelling coming.

So `NOT_ATTEMPTED` is classified separately from `PENDING` and is the only
outcome eligible for a deadline: past `ABANDONED_AFTER_MS` (45 min) it settles
as `CANCELLED`. Without it, every cancelled checkout held, burned all seven
retries and dead-lettered — a queue of human work generated by customers simply
changing their minds.

Two guardrails on that deadline, both asserted in the specs:

- It acts only on a record the gateway **does** hold. "aamarPay has no record of
  this id" (`status: "Invalid-Data"`) also describes a wrong `AAMARPAY_STORE_ID`
  or `AAMARPAY_SIGNATURE_KEY`, and expiring transactions wholesale because of a
  config mistake is the exact failure the fail-closed design exists to prevent.
- `CANCELLED` is not final in the replay sense. Only `SUCCESS` short-circuits, so
  a genuinely-paid transaction that settles very late is still corrected upward.

### `PaymentTransaction.status`

```mermaid
stateDiagram-v2
    direction LR
    [*] --> INITIATED : row created with tranId

    INITIATED --> PENDING : aamarPay returned payment_url
    INITIATED --> FAILED : createSession() threw

    PENDING --> SUCCESS : verified — pay_status=successful<br/>or status_code=2, amount within 1.0 Tk
    PENDING --> FAILED : verified — pay_status=failed
    PENDING --> CANCELLED : verified — pay_status=cancelled
    PENDING --> CANCELLED : gateway received nothing<br/>and the session is 45 min dead
    PENDING --> INVALID : tranId mismatch, or amount drift > 1.0 Tk
    PENDING --> PENDING : UNAVAILABLE / pending / unknown /<br/>received-nothing-yet → hold + queue a retry

    SUCCESS --> SUCCESS : replay → 'Already processed'
    SUCCESS --> REFUNDED : enum member only — <b>no code path</b>

    note left of INVALID
      Not "failed". INVALID means the evidence
      contradicts itself and a human should look.
    end note
    note right of PENDING
      Only SUCCESS short-circuits a replay, so a
      later verification can still correct a
      FAILED / CANCELLED / INVALID row upward.
    end note
```

`INVALID` and `REFUNDED` are the two states worth being precise about:

- **`INVALID`** is written only by `markInvalid`, and only when the gateway's
  own record disagrees with ours about *which* transaction or *how much*. It is
  a data-integrity alarm, not a payment outcome.
- **`REFUNDED`** exists in the Prisma enum and nothing writes it. Refunds are
  handled out of band in the aamarPay dashboard today. If you add a refund path,
  it belongs here, next to `markInvalid`, and it must not go through the
  callback routes.

## The callback routes

```mermaid
sequenceDiagram
    autonumber
    participant B as Customer browser
    participant AP as aamarPay
    participant API as PaymentsController
    participant S as PaymentsService
    participant DB as Postgres
    participant Q as BullMQ (payment-verification)

    B->>AP: pays on gateway_page_url
    par browser redirect
        AP->>API: POST /payments/success|fail|cancel (form body)
    and server-to-server
        AP->>API: POST /payments/ipn
    end
    API->>API: flattenPayload(body) → mer_txnid
    Note over API: which URL was hit is a hint<br/>about the redirect, nothing more
    API->>S: validateAndFinalize(tranId, payload)
    S->>DB: SELECT … WHERE tranId = ?
    S->>AP: GET searchUrl?request_id=tranId (10 s timeout)
    AP-->>S: {mer_txnid, amount, pay_status, …}
    alt verified final
        S->>DB: UPDATE payment_transaction …
        opt SUCCESS
            S->>DB: PrintOrder.status = RECEIVED
            S->>DB: assignSerial() → serialNo
        end
    else unavailable / still pending
        S->>DB: meta.verification only
        S->>Q: add('verify', {tranId}, {jobId: verify:tranId})
    end
    S-->>API: {success, message}
    API-->>B: 302 FRONTEND_URL/your-prints?status=…&tran_id=…
    API-->>AP: (ipn) 200 {detail: message}
```

- **`jobId: verify:<tranId>`** is why a success callback and an IPN for the same
  transaction do not queue the same work twice. A job that has already
  *finished* is removed before re-adding: BullMQ silently ignores an `add` for
  an existing jobId, and with `removeOnFail: false` the retained dead job would
  otherwise make that transaction permanently unqueueable — the record of the
  problem being the thing that prevented the retry.
- **A verified success on the `/fail` URL is still a success.** The gateway's
  record outranks whichever URL the browser happened to land on.
- **`fallbackStatus`** (`'failed'` / `'cancelled'`) only ever reaches the
  redirect query string. It is never written anywhere.
- A body with no transaction id redirects with `reason=missing_tran_id`; on
  `/ipn` it returns `{detail: 'Missing tran_id'}`. Neither touches the database,
  and both now log the field names that *were* present at `error` level — this
  branch is unreachable in normal operation, and its silence is what let the
  `tran_id`/`mer_txnid` bug run unnoticed in production.
- **These routes must stay out of `GUEST_SESSION_ROUTES`.** The guest-session
  middleware mints a cookie on any request that arrives without one, and a
  gateway callback always does — on `/payments/success` that `Set-Cookie` rode
  the redirect back to the browser and cost the payer ownership of their own
  order. See `src/common/guest-session.middleware.ts`.

## Reconciliation

The out-of-band half of failing closed. Without it, a 30-second gateway outage
would strand a customer's genuinely-paid order in `PENDING` permanently.

| | |
|---|---|
| Queue | `payment-verification` |
| Attempts | 7, exponential backoff from 60 s → roughly 1, 2, 4 … 32 min ≈ **an hour of cover** |
| `removeOnComplete` | 1000 |
| `removeOnFail` | **`false`** — a dead job is the record that a real customer's money may have moved |
| Concurrency | 1 — no reason to hammer the gateway |
| Where it runs | the **API** process, not the `worker` container: one HTTP GET plus one row update, and it needs the `PaymentsService` that owns the `AWAITING_PAYMENT → RECEIVED` transition |

`reconcile(tranId)` takes **no callback body at all** — by that point there is
nothing to trust but the gateway. It throws while the outcome is unknown, which
is exactly what makes BullMQ back off and try again; a missing payment row
returns instead of throwing, or the job would loop forever.

If Redis is down, `scheduleReconciliation` logs and swallows the error: a 500 on
the gateway's callback would make aamarPay retry the IPN anyway, and the
transaction is already recorded as needing attention.

**Operationally:** the failed set of `payment-verification` is a work queue for
a human. So is `status = INVALID`, and so is any row whose
`meta.verification.attempts` is climbing.

## `AamarPayProvider`

- **No `||` fallbacks on the four config keys.** `AAMARPAY_STORE_ID`,
  `AAMARPAY_SIGNATURE_KEY`, `AAMARPAY_BASE_URL` and `AAMARPAY_SEARCH_URL` are in
  `REQUIRED` in `env.validation.ts`, so a missing value fails the boot health
  check instead of quietly paying against the sandbox in production — where
  orders would look paid while no money moved.
- **`createSession`** posts form-encoded, and treats `result !== 'true'` as a
  failure even on HTTP 200.
- **`searchTransaction`** is bounded by `AbortSignal.timeout(10_000)`. It runs
  inside a callback request and an unbounded `fetch` would hang it until the
  gateway's own TCP timeout. Every failure mode **throws**, because the caller
  fails closed on a throw. The body is parsed by hand rather than with
  `res.json()` so that an HTML error page shows up readably in the log line that
  records the refusal.

## Invariants to preserve

- No `amount` or `currency` in `InitiatePaymentDto`, ever.
- No identity parameter on `createPaymentSession` — only `owner`.
- The callback body reaches `callbackPayload` and stops there — except for the
  transaction id, which only ever selects a row.
- `settleFromGateway` is the only writer of `PaymentTransaction.status` after
  init, and `promoteOrder` is the only writer of `PrintOrder.status = RECEIVED`
  anywhere in the codebase. Do not scatter that transition into other services.
- `promoteOrder` keeps its `status: 'AWAITING_PAYMENT'` guard. It runs on the
  replay path too, and without the guard a late callback would reset an order
  the shop had already moved to `PRINTED` — routing around the forward-only rule
  that `PrintOrderService.updateStatuses` enforces.
- A hold must never write `status`.
- Order promotion and serial minting stay non-fatal.
- Only `NOT_ATTEMPTED` may ever be aged out. Never `UNAVAILABLE`, never
  `UNKNOWN`.

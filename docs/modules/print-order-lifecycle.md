# The print order lifecycle

One document, end to end: a file lands on a customer's phone and comes off a
printer in a shop. Every state any part of that order can be in, who may write
it, and what happens when a step fails.

Module detail lives in [Orders](orders/README.md) and
[Payments](payments/README.md); this is the joined-up view.

---

## Four state machines, not one

An "order" is not one status column. Four independent lifecycles run alongside
each other, and conflating any two of them has been a bug at least once:

| # | State | Column | Written by | Direction |
|---|---|---|---|---|
| 1 | Upload | `FileProcess.status` | the `file-process` worker | forward-only, terminal |
| 2 | Money | `PaymentTransaction.status` | `PaymentsService` only | mostly forward; can be re-decided |
| 3 | Fulfilment | `PrintOrder.status` | payments (once), then the shop | **strictly forward-only** |
| 4 | Machine | `PrintOrderProgress.state` | the Go print client | free-form, bidirectional |

```mermaid
flowchart LR
    subgraph U["1 · FileProcess.status"]
        direction LR
        P[PROCESSING] --> D[DONE]
        P --> FF[FAILED]
    end
    subgraph M["2 · PaymentTransaction.status"]
        direction LR
        I[INITIATED] --> PE[PENDING] --> SU[SUCCESS]
        PE --> FA[FAILED]
        PE --> CA[CANCELLED]
        PE --> IV[INVALID]
    end
    subgraph O["3 · PrintOrder.status"]
        direction LR
        AW[AWAITING_PAYMENT] --> RE[RECEIVED] --> PR[PRINTED] --> SE[SENT]
    end
    subgraph G["4 · PrintOrderProgress.state"]
        direction LR
        CL[CLAIMED] --> DL[DOWNLOADING] --> PRG[PRINTING] --> DN[DONE]
        PRG <--> NA[NEEDS_ATTENTION]
    end

    D -.->|"file may join an order"| AW
    SU ==>|"the only writer"| RE
    RE -.->|"job becomes visible to the shop"| CL
    DN -.->|"operator confirms"| PR

    style SU fill:#23863622,stroke:#238636
    style RE fill:#23863622,stroke:#238636
```

Only one arrow between machines is automatic and enforced in code: **verified
payment success → `RECEIVED`**. The dotted ones are humans and machines acting
on what they can see.

## The happy path

```mermaid
sequenceDiagram
    autonumber
    participant C as Customer
    participant API as PrintoBD API
    participant W as file-process worker
    participant R2 as R2 (private bucket)
    participant AP as aamarPay
    participant SH as Shop (print client)

    C->>API: POST /file-process (multipart)
    API->>API: extension allowlist + magic-byte check + 50/day quota
    API->>R2: PUT uploads/<uuid><ext>
    API->>API: FileProcess PROCESSING
    API-->>C: {id, queueJobId, status}
    W->>R2: fetch bytes
    W->>API: totalPages + per-page inkCoveragePct → <b>DONE</b>
    C->>API: GET /file-process/:id (poll until DONE)

    C->>API: POST /print-order {printerId, prints[]}
    API->>API: price each line, tx: PrintOrder <b>AWAITING_PAYMENT</b> + Prints
    API->>AP: createSession(amount from persisted rows)
    AP-->>API: payment_url → PaymentTransaction <b>PENDING</b>
    API-->>C: {orderId, tranId, gateway_url}

    C->>AP: pays
    AP->>API: POST /payments/success (and /ipn)
    API->>AP: GET searchTransaction(tranId)
    AP-->>API: pay_status=successful, amount
    API->>API: payment <b>SUCCESS</b> · order <b>RECEIVED</b> · serialNo "08-100"
    API-->>C: redirect /your-prints?status=success

    SH->>API: GET /print-order/my-printer-orders
    API-->>SH: paid orders only, with totalPages per print
    SH->>API: GET /file-process/:id/download-url
    API-->>SH: presigned URL (short TTL)
    SH->>API: POST /print-order/:id/progress (CLAIMED → … → DONE)
    SH->>API: POST /print-order/update-status → <b>PRINTED</b>
    C->>SH: collects, quoting "08-100"
    SH->>API: POST /print-order/update-status → <b>SENT</b>
```

## Every state, in order

### 1 · Upload — `FileProcess.status`

| State | Meaning | Exits |
|---|---|---|
| `PROCESSING` | Row created, bytes in R2, job queued. Page count and ink coverage unknown. | → `DONE`, → `FAILED` |
| `DONE` | `totalPages` and `inkCoveragePct[]` are populated. **Only now may the file join an order.** | terminal |
| `FAILED` | The worker could not read it, or the enqueue itself failed (a Redis blip marks the row `FAILED` rather than orphaning it in `PROCESSING` forever). | terminal |

The file is not priced or ordered here. Refused before anything is stored: an
extension outside the allowlist, bytes that do not match the extension, or more
than `UPLOAD_QUOTA_PER_DAY` (50) uploads per owner in a rolling 24 h.

The R2 object key never leaves the API. Reads are always a short-lived
presigned URL from `GET /file-process/:id/download-url`, which authorises first:
the owner, **or** the operator of the printer for an order containing this file
that has a `SUCCESS` payment. Nobody else, ever.

### 2 · Order created — `PrintOrder.status = AWAITING_PAYMENT`

Everything the order will ever be priced at is fixed at this moment:
`Print.cost` per line item (rounded Tk) and `PrintOrder.platformFee` (1 Tk). No
amount will ever be read from a request again.

`AWAITING_PAYMENT` is unfulfillable **by construction**:

- it is excluded from `my-printer-orders`, which additionally requires a
  `SUCCESS` payment;
- it is not a member of the update-status DTO enum, so it cannot be a *target*;
- `updateStatuses` refuses an order in it outright, so it cannot be a *source*;
- files inside it are not downloadable by the shop, because
  `isPrinterForFile` also requires a `SUCCESS` payment.

Four independent gates. That redundancy is deliberate.

### 3 · Money — `PaymentTransaction.status`

| State | Meaning | Terminal? |
|---|---|---|
| `INITIATED` | Row exists with a `tranId`; aamarPay has not been called yet. | no |
| `PENDING` | The gateway returned a `payment_url`. The customer is on it, or has abandoned it. Also where a transaction **stays** whenever verification is unavailable. | no |
| `SUCCESS` | Verified server-to-server: `pay_status=successful` or `status_code=2`, and the amount agrees within 1.0 Tk. `paidAt` set. | yes — the only replay short-circuit |
| `FAILED` | Either `createSession()` threw at init, or the gateway's own record says `failed`. | practically |
| `CANCELLED` | The gateway's record says `cancelled`, **or** it says it has received nothing (`Not-Available` / `status_code: "0"`) and the session is more than 45 minutes old. The second clause is what settles cancelled and abandoned checkouts — aamarPay never gives those a "cancelled" spelling of their own. | practically |
| `INVALID` | The verified record names a different transaction, or the amount is off by more than 1.0 Tk. **A data-integrity alarm, not a payment outcome.** | practically — needs a human |
| `REFUNDED` | Enum member with **no code path**. Refunds happen in the aamarPay dashboard today. | — |

"Practically terminal": only `SUCCESS` short-circuits a replay, so a later
verification of a `FAILED` / `CANCELLED` / `INVALID` row can still re-decide it.
Nothing walks a `SUCCESS` backwards.

An order can accumulate several transactions — one per `POST /payments/init` —
but only while it is still `AWAITING_PAYMENT`; a settled order cannot have a
second session minted against it.

### 4 · Paid — `PrintOrder.status = RECEIVED`

Written **only** by `PaymentsService.settleFromGateway`, and only after the
server-to-server check. In the same step:

- `serialNo` is minted — `DD-XXX`, day-of-month plus a per-printer counter
  starting at 100 that resets at local (`Asia/Dhaka`) midnight. Abandoned
  checkouts never consume a number, because minting happens here and not at
  create time. Minting failure is logged, not fatal.
- The order becomes visible to the shop, and its files become downloadable by
  that shop's operator.

### 4½ · The printer's own switch — `Printer.state`

Orthogonal to everything above: an operator's explicit statement about whether
the machine is open. It gates entry to this lifecycle, and at its strongest
setting the fulfilment poll too — but never the status writes.

| `state` | New orders | The machine's poll | `update-status` |
|---|---|---|---|
| `ONLINE` | accepted | paid queue | works |
| `DRAINING` | refused `400` | paid queue | works |
| `OFFLINE` | refused `400` | **empty** | works |

`DRAINING` is closing time — the door shuts and the queue drains. `OFFLINE` is a
machine that cannot print at all.

`update-status` is deliberately ungated in every state. An operator must be able
to mark work done on a closed machine — including work printed by hand — and the
paper deduction below has to follow it, or a retired printer's stock stays wrong
forever.

> `OFFLINE` has no undo for the customer. `cancel` refuses any order with a
> `SUCCESS` payment, so a paid `RECEIVED` order on an `OFFLINE` printer can be
> neither printed nor cancelled by anyone. Prefer `DRAINING` and let the queue
> empty. Full rules: [printer contract](printer/api-contract/README.md#printer-state).

### 5 · Fulfilment — `PRINTED`, then `SENT`

Both are set by the shop through `POST /print-order/update-status`: bulk,
all-or-nothing, forward-only, and idempotent at equal rank. `SENT` has no path
back — re-opening a fulfilled job would put it back in the queue.

**Paper leaves the tray here.** Reaching `PRINTED` — or `SENT`, which may be
reached directly from `RECEIVED` — subtracts the order's `sheetsRequired` from
`Printer.storedPages`, in the same transaction as the status write.

This is the only axis that touches printer stock, and it is the right one: it is
the point at which the system knows a job was actually produced. The deduction is
guarded on `PrintOrder.paperDeductedAt IS NULL` rather than on the transition,
because the transition is idempotent by design and the print client does retry
it. An order walked `RECEIVED → PRINTED → SENT` is deducted exactly once.

The sheets were reserved at placement: the availability check at order creation
counts every order that is past `AWAITING_PAYMENT` and has not yet been deducted
as already owing its paper, so the queue cannot be over-committed while it waits
here.

### 6 · The machine's own view — `PrintOrderProgress.state`

Reported continuously by the Go client and **never** written to
`PrintOrder.status`. A free `String`, because the vocabulary lives in a binary
that ships on its own schedule; an unrecognised value is worth recording, not
rejecting.

| State | Meaning |
|---|---|
| `CLAIMED` | The device has taken the job. |
| `DOWNLOADING` | Fetching the documents via presigned URLs. |
| `PRINTING` | Submitting page-range chunks to CUPS; `chunksDone`/`chunksTotal`/`sheetsDone` tick. |
| `BANNER` | Printing the separator sheet that carries the serial number. |
| `NEEDS_ATTENTION` | Stopped. `attentionReason` carries the CUPS reason: `OUT_OF_PAPER`, `PAPER_JAM`, … |
| `DONE` | The device is finished. Does **not** by itself move the order to `PRINTED`, and does **not** deduct paper — both wait for `update-status`. |
| `FAILED` | The device gave up. The order stays `RECEIVED` — still owed to a customer who has paid, and still holding its reserved sheets. |

This axis moves in both directions (`PRINTING → NEEDS_ATTENTION → PRINTING`),
which is precisely why it is not part of the order enum:
`attentionReason` is *cleared* when a state arrives without one, because
recovery from a jam is reported as the absence of a reason.

Chunking exists because `totalPages` is flattened into the shop's order
payload: without it the client submits whole documents, and a job killed at page
90 of 100 reprints from page 1.

## Everything that can go wrong

```mermaid
flowchart TD
    A["Upload"] -->|"bad extension / magic bytes / quota"| A1["4xx, nothing stored"]
    A -->|"worker cannot parse"| A2["FileProcess FAILED<br/>→ order creation refuses the file"]
    A -->|"Redis down at enqueue"| A3["FileProcess FAILED + 503<br/>→ client re-uploads"]

    B["Create order"] -->|"printer has no connected operator"| B1["400 — nobody could ever fulfil it"]
    B -->|"file not DONE / not owned / already in an order"| B2["400 or 404"]
    B -->|"createSession() throws"| B3["<b>Order row survives</b> in AWAITING_PAYMENT<br/>payment FAILED · client creates a new order"]

    C["Customer at the gateway"] -->|"abandons the page"| C1["holds while the session could still be live,<br/>then CANCELLED after 45 min<br/>order stays AWAITING_PAYMENT · no serial burned"]
    C -->|"cancels"| C1
    C -->|"pays"| D["Callback"]

    D -->|"gateway unreachable / timeout / non-JSON / no mer_txnid"| D1["<b>HOLD</b> — status untouched<br/>queued: 7 attempts over ~1 h"]
    D1 -->|"a retry verifies"| E["SUCCESS → RECEIVED (late but correct)"]
    D1 -->|"all 7 exhausted"| D2["job kept in the failed set<br/><b>a human must look</b>"]
    D -->|"pay_status pending/processing/unrecognised"| D1
    D -->|"amount off by > 1.0 Tk, or tranId mismatch"| D3["<b>INVALID</b> — order stays unfulfillable"]
    D -->|"forged POST to /success or /fail"| D4["gateway lookup decides;<br/>a forged body achieves nothing"]
    D -->|"success callback AND ipn both arrive"| D5["second one: 'Already processed'<br/>one jobId, one serial"]

    E --> F["Shop"]
    F -->|"printer jams"| F1["progress NEEDS_ATTENTION + reason<br/>order still RECEIVED"]
    F -->|"client gives up"| F2["progress FAILED<br/>order still RECEIVED — still owed"]
    F -->|"serial mint fails"| F3["logged, payment still SUCCESS<br/>backfill serialNo by hand"]
    F -->|"tries to walk SENT → RECEIVED"| F4["400 — forward-only"]

    style D1 fill:#d2992222,stroke:#d29922
    style D3 fill:#f8514922,stroke:#f85149
    style D2 fill:#f8514922,stroke:#f85149
    style B3 fill:#d2992222,stroke:#d29922
```

### The states a human has to resolve

Nothing in the system clears these on its own:

1. **`PaymentTransaction.status = INVALID`** — the gateway's record disagrees
   with ours about which transaction or how much. The order is still unpaid and
   unfulfillable.
2. **A dead job in the `payment-verification` failed set** — about an hour of
   retries could not reach a decision. `removeOnFail: false` keeps it precisely
   so someone sees it. The customer's money may well have moved.
3. **A climbing `meta.verification.attempts`** on a `PENDING` row.
4. **A `SUCCESS`/`RECEIVED` order with `serialNo = null`** — the counter
   misbehaved. Any later callback or reconciliation for that transaction now
   re-attempts the promotion and the mint, so this often self-heals; if the
   gateway sends nothing further, backfill it.
5. **`RECEIVED` with `progress.state = FAILED`** — paid, not printed, and the
   device has stopped trying.

## Who owns the order along the way

An order is created by an account (`userId`) **or** by a guest session
(`anonId`, a 256-bit CSPRNG value in an httpOnly cookie) — never both. The
columns are stamped once, at create time.

```mermaid
flowchart LR
    G["Guest places order<br/>{userId: null, anonId: X}"] -->|"signs in later"| CLAIM["GuestClaimService.claimForUser<br/>updateMany where userId IS NULL AND anonId = X<br/>→ {userId: N, anonId: null}"]
    CLAIM --> OWNED["{userId: N, anonId: null}"]
    U["Signed-in user places order"] --> OWNED

    OWNED -.->|"never"| G
```

- Only rows still carrying `userId: null` are claimable, so an order owned by an
  account can never be moved to another one.
- Claiming never throws: a successful login must not become a 500 because the
  bookkeeping failed. The worst case is that orders stay invisible until the
  next sign-in.
- Payment callbacks are **not** guest-session routes. Minting a cookie on a
  route entered without one hands a new identity to a caller who already had
  one — on `/payments/success` that cost the payer their own order.

## Quick reference

| Question | Answer |
|---|---|
| What makes an order fulfillable? | A `SUCCESS` payment verified server-to-server. Nothing else. |
| Who may write `AWAITING_PAYMENT → RECEIVED`? | `PaymentsService.settleFromGateway`, and only there. |
| When is the serial minted? | At verified payment success — never at create. |
| Can an order go backwards? | No. `STATUS_RANK` is enforced; equal ranks are idempotent. |
| Can a shop see an unpaid order? | No — two independent conditions must both fail first. |
| Can a client name the price? | No. It is recomputed from persisted `Print.cost` + `platformFee`. |
| Is a callback body ever trusted? | Only for `mer_txnid`, which selects a row. It is stored as evidence and read for nothing else. |
| Where does "printing right now" live? | `PrintOrderProgress`, a separate table on a separate axis. |
| What clears a stuck `PENDING`? | The `payment-verification` queue, or a person. |

# Payments Module — API Contract

Base path: `/api/payments` (`API_PREFIX` = `api`).

Source: `src/payments/payments.controller.ts`, `src/payments/payments.service.ts`.

This module has two very different halves: **`POST /init`**, called by our own frontend to open an aamarPay checkout session, and the **four gateway callback routes** (`/success`, `/fail`, `/cancel`, `/ipn`), called by aamarPay itself (or a browser redirect it issues) and treated as **fully untrusted** notifications.

## Auth & guards

| Route | Guard | Notes |
|---|---|---|
| `POST /init` | `PublicAuthGuard` | Identity via `@Owner()` — account or guest |
| `POST /success`, `/fail`, `/cancel` | none | Unauthenticated; hit by the gateway's redirect or the customer's browser |
| `POST /ipn` | none | Unauthenticated; server-to-server webhook from aamarPay |

The four callback routes are **CSRF-exempt** (`src/common/csrf.ts` — `PAYMENT_CALLBACK_PATHS`) — they're driven by the gateway, never by our own frontend JS, so they can never carry a token we issued. This is not a hole: nothing in this module trusts the callback body to decide an outcome (see below).

Global pipeline shared with the rest of the API otherwise applies: `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })` on `POST /init` only (the callback routes accept `@Body() body: any` with no DTO — see below), errors normalized to `{ statusCode, message, requestId }`.

## The core trust rule

**No callback body is ever trusted to decide a payment's outcome.** Every one of `/success`, `/fail`, `/cancel`, `/ipn` funnels into the same method, `validateAndFinalize`, which:

1. Extracts only a transaction id (`mer_txnid`, falling back to `tran_id`) from the body — nothing else in the body is read for a decision.
2. Independently asks aamarPay's Search Transaction API what it thinks happened to that id.
3. Settles the transaction **only** from that server-to-server answer.

This means:
- `POST /payments/fail` with a real transaction's id **cannot** flip a genuinely successful payment to failed — the route name is a hint about which URL the browser landed on, nothing more.
- If the gateway lookup itself fails or times out, the transaction is left exactly where it was (`settled: false`) and a reconciliation retry is queued (via `payment-verification` BullMQ queue) rather than guessing from the untrusted body.
- A verified amount that differs from the persisted order total by more than **1.00 Tk** marks the transaction `INVALID`, not `SUCCESS` — the tolerance only absorbs the gateway's own rounding.

## Amount & identity — never client-supplied

`POST /init` carries no `amount`, no `currency`, and no `userId`/`anonId`:

- The charged amount is always recomputed server-side from the target order's persisted `Print.cost` values plus `platformFee`.
- The payer identity comes only from `@Owner()` (verified JWT or the guest-session cookie) — the DTO has no field for it.
- An `expectedAmount` some *internal* callers (e.g. `PrintOrderService.create`) pass in is a **cross-check only**: a mismatch against the persisted order total is refused outright rather than either number being trusted.

---

## `POST /api/payments/init`

Open (or resume) an aamarPay checkout session for an order the caller owns.

**Guard:** `PublicAuthGuard`

### Request body — `InitiatePaymentDto`

| Field | Type | Required | Constraints |
|---|---|---|---|
| `printOrderId` | `number` | yes | positive integer |
| `cus_name` | `string` | yes | non-empty |
| `cus_email` | `string` | yes | valid email |
| `cus_phone` | `string` | yes | valid Bangladeshi phone number (`@IsPhoneNumber('BD')`) |
| `cus_add1` | `string` | no | — |

```json
{
  "printOrderId": 15,
  "cus_name": "John Doe",
  "cus_email": "john@example.com",
  "cus_phone": "+8801700000000",
  "cus_add1": "Dhaka"
}
```

### Validation sequence

1. The order must exist and be owned by the caller (matched the same way as everywhere else — `userId` or `{ userId: null, anonId }`) → `404` (not `403` — a distinct refusal would confirm the order exists to a stranger).
2. The order must be `AWAITING_PAYMENT` → `400` otherwise.
3. The order must have at least one `Print` line item → `400`.
4. **Session reuse:** if a `PENDING` transaction for this order already has a `gatewayPageUrl` and was created within the last **45 minutes** (`ABANDONED_AFTER_MS`), that same session is returned rather than opening a second one — this is what stops a double-tab or an impatient retry from producing two simultaneously-payable checkout pages (and a double charge) for the same order. The check runs under a row lock on the order, so two concurrent `init` calls can't both create one.
5. Otherwise, a new `PaymentTransaction` (`status: INITIATED`) is created, aamarPay's session-create API is called, and the row is updated to `status: PENDING` with the returned `gatewayPageUrl`.

### Response — `200 OK`

```json
{
  "payment_id": 101,
  "tran_id": "A1B2C3D4E5F6...",
  "gateway_page_url": "https://sandbox.aamarpay.com/jsonpost.php?..."
}
```

### Errors

| Status | Cause |
|---|---|
| `400` | Validation failure; order not `AWAITING_PAYMENT`; order has no chargeable line items; `expectedAmount` (internal callers only) doesn't match the order total |
| `403` | Neither signed in nor carrying a usable guest session |
| `404` | Order doesn't exist or isn't owned by the caller |
| `5xx` | aamarPay's session-create call itself failed (the transaction row is marked `FAILED` and the error propagates) |

---

## `POST /api/payments/success`, `/fail`, `/cancel`

The three URLs aamarPay redirects the customer's browser to after checkout. **Unauthenticated, unvalidated by DTO** (`@Body() body: any`) — the body is form-encoded (`application/x-www-form-urlencoded`), not JSON, since aamarPay posts a form.

**Guard:** none.
**Rate limit:** `6` requests / `60s`, keyed **per transaction id** (`mer_txnid`), not per IP — `AppThrottlerGuard` is configured to key these four routes that way, so the gateway (effectively one caller) isn't rate-limited as if it were one IP, while a single transaction can't be hammered.

### Behavior

All three routes call the same internal handler and differ only in the status they redirect to **if** the gateway's own record says the payment did not succeed:

- `/success` and `/fail` both fall back to `failed` in the redirect.
- `/cancel` falls back to `cancelled`.

**A verified `SUCCESS` from the gateway always wins**, regardless of which of the three URLs was hit — landing on `/fail` with a transaction the gateway confirms was paid still redirects to the success page. The URL a browser lands on reflects the *client-side* JS decision at the gateway, which is not authoritative.

### Response — `302 Found` (redirect)

Redirects to `{FRONTEND_URL}/your-prints?status=success&tran_id=...` on a verified success, or `{FRONTEND_URL}/your-prints?status={failed|cancelled}&tran_id=...&reason=...` otherwise. `FRONTEND_URL` defaults to `http://localhost:3000` if unset.

If the body carries no extractable transaction id at all (logged at `error` level — this should be unreachable in normal operation), the redirect goes to `?status=failed&reason=missing_tran_id` without attempting any gateway lookup.

### Errors

These routes always return `200`-class behavior (a redirect) to the browser — there is no error status a customer's browser would see. Failures are internal: a gateway lookup failure leaves the transaction unsettled and queues a reconciliation retry; the customer still gets a redirect (to `failed`/`cancelled` with a `reason` explaining verification is pending/unavailable).

| Condition | Outcome |
|---|---|
| No transaction id in body | Redirect to `failed`, no gateway call made |
| Unknown `tran_id` (no matching `PaymentTransaction`) | Handled inside `validateAndFinalize`; redirect reflects `success: false` |
| Gateway lookup unavailable/times out | Transaction left unsettled; reconciliation job queued; redirect uses the fallback status with a `reason` |

---

## `POST /api/payments/ipn`

aamarPay's server-to-server Instant Payment Notification. Same settlement path as the three browser callbacks, but answers JSON instead of redirecting (there's no browser on the other end).

**Guard:** none.
**Rate limit:** `6` requests / `60s`, keyed per transaction id.

### Request

Form-encoded body containing at minimum `mer_txnid` (or `tran_id`). Every other field is read only after independent gateway verification, never trusted directly.

### Response — `200 OK`

```json
{ "detail": "SUCCESS" }
```

`detail` is one of: `SUCCESS`, `FAILED`, `CANCELLED`, `INVALID`, `Already processed`, `Payment verification unavailable`, `Payment not found`, or `Missing tran_id`.

### Errors

Always answers `200` — there is no failure status a webhook sender would see; aamarPay is expected to treat a non-2xx as "retry," and every outcome here (including "gateway unreachable, retrying internally") is represented in the JSON body instead, per the same idempotent/fail-closed design as the browser callbacks.

---

## Reconciliation (not an HTTP endpoint, documented for completeness)

Two background mechanisms exist because the callback path above is not guaranteed to run for every transaction (a customer can close the tab before any callback fires):

- **`payment-verification` BullMQ queue** — a per-transaction retry, queued whenever a callback/IPN could not get a definitive answer from the gateway (`scheduleReconciliation`). Deduplicated by a `verify:{tranId}` job id.
- **Periodic sweep (`sweepUnsettled`)** — picks up transactions that are still `INITIATED`/`PENDING` and stale (older than the sweep threshold) with no callback ever received, and separately repairs any `SUCCESS` transaction whose order was never fully promoted to `RECEIVED`/assigned a serial (a crash between the two non-transactional writes in `promoteOrder`).

Neither is reachable directly by a client; they exist so a lost callback or a mid-settlement crash self-heals without a human.

---

## Summary table

| Method | Path | Guard | Body | Success |
|---|---|---|---|---|
| POST | `/api/payments/init` | `PublicAuthGuard` | `InitiatePaymentDto` | `200` |
| POST | `/api/payments/success` | none (CSRF-exempt) | form body, untrusted | `302` |
| POST | `/api/payments/fail` | none (CSRF-exempt) | form body, untrusted | `302` |
| POST | `/api/payments/cancel` | none (CSRF-exempt) | form body, untrusted | `302` |
| POST | `/api/payments/ipn` | none (CSRF-exempt) | form body, untrusted | `200` |

# aamarPay Integration — API Contract

This app uses [aamarPay](https://aamarpay.com) as its payment gateway (replaces the
previous SSLCommerz integration). This doc covers both aamarPay's external API and
this app's own `/payments` endpoints that wrap it.

Code: `src/payments/aamarpay.provider.ts` (gateway HTTP client),
`src/payments/payments.service.ts` (business logic), `src/payments/payments.controller.ts`
(routes).

## Environment variables

| Var                     | Default (sandbox)                                              |
| ------------------------ | ---------------------------------------------------------------- |
| `AAMARPAY_STORE_ID`      | `aamarpaytest`                                                    |
| `AAMARPAY_SIGNATURE_KEY` | `dbb74894e82415a2f7ff0ec3a97e4183`                                 |
| `AAMARPAY_BASE_URL`      | `https://sandbox.aamarpay.com/index.php`                          |
| `AAMARPAY_SEARCH_URL`    | `https://sandbox.aamarpay.com/api/v1/trxcheck/request.php`        |
| `BACKEND_URL`            | `http://localhost:3005` — used to build `success_url`/`fail_url`/`cancel_url` |
| `FRONTEND_URL`           | `http://localhost:3000` — where the browser is redirected after payment |

For live mode, get real `AAMARPAY_STORE_ID` / `AAMARPAY_SIGNATURE_KEY` from
`support@aamarpay.com` and point `AAMARPAY_BASE_URL` /`AAMARPAY_SEARCH_URL` at
`https://secure.aamarpay.com/...`.

**Production checklist:** `BACKEND_URL` and `FRONTEND_URL` both silently fall back to
`localhost` if unset (`ConfigService.get(...) || 'http://localhost:...'`), so a missing
env var on the server does not fail loudly — it just redirects users to localhost after
payment. On the production host, set them in the `printo` container's env file
(`.env.printo`, referenced by `docker-compose.prod.yml`):

```
BACKEND_URL=https://api.printobd.com
FRONTEND_URL=https://printobd.com
```

---

## aamarPay external APIs

### 1. Initiate Payment

Called from `AamarPayProvider.createSession()`.

- **Sandbox:** `POST https://sandbox.aamarpay.com/index.php`
- **Live:** `POST https://secure.aamarpay.com/index.php`
- Content-Type: `application/x-www-form-urlencoded`

Request fields (all sent as form data):

| Field           | Required | Notes                                             |
| --------------- | -------- | -------------------------------------------------- |
| `store_id`      | yes      | injected by the provider                            |
| `signature_key` | yes      | injected by the provider                            |
| `tran_id`       | yes      | our `PaymentTransaction.tranId`, max 32 chars       |
| `amount`        | yes      | decimal, no currency symbols                        |
| `currency`      | yes      | e.g. `BDT`                                          |
| `desc`          | yes      |                                                     |
| `cus_name`      | yes      |                                                     |
| `cus_email`     | yes      |                                                     |
| `cus_phone`     | yes      |                                                     |
| `success_url`   | yes      | `${BACKEND_URL}/payments/success`                  |
| `fail_url`      | yes      | `${BACKEND_URL}/payments/fail`                     |
| `cancel_url`    | yes      | `${BACKEND_URL}/payments/cancel`                   |
| `type`          | yes      | always `json`, injected by the provider             |
| `cus_add1/2`, `cus_city`, `cus_state`, `cus_country` | no | optional address fields |
| `opt_a/b/c/d`   | no       | not currently used                                  |

Response:

```json
{ "result": "true", "payment_url": "https://sandbox.aamarpay.com/paynow.php?track=..." }
```

`createSession()` throws if `result` isn't `"true"`. On success `PaymentsService`
stores `gatewayPageUrl = payment_url` and moves the local `PaymentTransaction` to
`PENDING`; the caller (`POST /payments/init`) returns `gateway_page_url` for the
frontend to redirect to.

### 2. Webhook / redirect payload (IPN, success_url, fail_url, cancel_url)

aamarPay POSTs this shape to `success_url` on completion, and also to a configured
IPN listener URL (set up with aamarPay support) for successful payments:

```json
{
  "pg_txnid": "AAMXXXXXXXXXXXX",
  "mer_txnid": "XXXXXXXXXX",
  "amount": "10.00",
  "amount_bdt": "10.00",
  "pay_status": "Successful",
  "status_code": "2",
  "card_type": "...",
  "bank_trxid": "...",
  "risk_level": null,
  "risk_title": "Not-Available",
  "...": "..."
}
```

**This payload is never trusted on its own** — see below.

> **Only the success leg is reliably a POST.** A customer who cancels on the
> checkout page, or whose payment is declined, is returned to `cancel_url` /
> `fail_url` by an ordinary browser **redirect** — a GET, with whatever fields
> there are in the query string and often none at all. All three return routes
> are therefore registered for both methods, and
> `PaymentsController.mergeCallbackFields` reads the query and the body
> together. POST-only routes make a cancelled payment a 404 in the customer's
> browser: they never reach `/your-prints`, while paying works fine — a
> failure that only ever shows up on the unhappy path.

> **`mer_txnid`, not `tran_id`.** `tran_id` is the field name on the *initiate*
> request only (the table above); aamarPay renames it to `mer_txnid` in every
> response and every callback, and there is no `tran_id` key in any body it
> sends. `PaymentsController.extractTranId` reads `mer_txnid` first and accepts
> `tran_id` only as a legacy fallback.
>
> Reading `payload.tran_id` here is a silent, total outage: the id comes back
> `undefined`, every callback route returns "missing tran_id" before verifying,
> and no payment can leave `PENDING` and no order can leave `AWAITING_PAYMENT`
> whether the customer paid, failed or cancelled. Guard it with a fixture that
> uses the real field name — the suite once passed green over exactly this bug.

### 3. Search Transaction (server-to-server verification)

Called from `AamarPayProvider.searchTransaction(requestId)`.

- **Sandbox:** `GET https://sandbox.aamarpay.com/api/v1/trxcheck/request.php`
- **Live:** `GET https://secure.aamarpay.com/api/v1/trxcheck/request.php`

Query params: `request_id` (= our `tran_id`, aka aamarPay's `mer_txnid`), `store_id`,
`signature_key`, `type=json`.

Response: same shape as the webhook payload above (`pay_status`, `status_code`,
`amount`, `pg_txnid`, `bank_trxid`, `card_type`, `risk_level`, `risk_title`, ...).

`status_code: "2"` / `pay_status: "Successful"` = paid. Always check both `amount`
and `status_code` per aamarPay's own guidance — a request can look "successful"
while amount fields disagree if tampered with in transit.

---

## This app's `/payments` routes

| Route                | Method | Guard              | Purpose                                                                 |
| --------------------- | ------ | ------------------- | ------------------------------------------------------------------------ |
| `/payments/init`      | POST   | `PublicAuthGuard`   | Creates a `PaymentTransaction` + aamarPay session, returns `gateway_page_url` |
| `/payments/success`   | POST + GET | none (called by aamarPay) | Verifies via Search Transaction, finalizes, redirects browser to `FRONTEND_URL` |
| `/payments/fail`      | POST + GET | none                | **Identical verification path.** The route name decides nothing; it only picks the `status=` the browser is redirected with |
| `/payments/cancel`    | POST + GET | none                | Identical verification path; redirects with `status=cancelled`            |
| `/payments/ipn`       | POST   | none (called by aamarPay) | Same verification path as `/success`, returns `{ detail }` JSON       |

### Verification flow (`PaymentsService.validateAndFinalize`)

The `success`/`ipn` callback body from aamarPay is **not authenticated** (aamarPay's
docs don't specify a signature to check on it, unlike SSLCommerz's `verify_sign`).
To avoid trusting a spoofable POST body, finalization re-fetches the transaction
from aamarPay directly:

1. Look up the local `PaymentTransaction` by the `mer_txnid` from the callback.
2. If already `SUCCESS`, short-circuit — but still re-run the order bookkeeping,
   which is non-fatal on the first pass and may not have completed.
3. Call `searchTransaction(payment.tranId)`. This is the **sole** source of
   truth. The callback `payload` is stored as evidence (`callbackPayload`) and
   read for nothing — there is deliberately **no fallback to the body** when the
   search fails; that was `docs/hardening-plan.md` #8, and a single gateway
   timeout used to turn a forged POST into proof of payment.
4. Verify `mer_txnid` matches our `tranId`; a mismatch is `INVALID`.
5. Verify `amount` matches the expected amount (tolerance 1.0, matching the old
   SSLCommerz tolerance); drift beyond it is `INVALID`.
6. Map `pay_status`/`status_code` → `SUCCESS` / `CANCELLED` / `FAILED`.
   `Not-Available` / `status_code: "0"` means the gateway has received nothing:
   held while the session could still be live, settled `CANCELLED` after 45
   minutes. Anything unrecognised, and any unavailable lookup, holds and is
   retried out of band — never settled.
7. On `SUCCESS`, promote the linked order `AWAITING_PAYMENT → RECEIVED` and mint
   its serial.

### `PaymentTransaction` field mapping (Prisma)

Existing columns (named after SSLCommerz originally) are reused for aamarPay's
equivalent fields — no schema rename, just different source fields:

| Column           | aamarPay source field       |
| ----------------- | ----------------------------- |
| `gateway`         | `"AAMARPAY"` (new default)     |
| `tranId`          | our generated `tran_id` / aamarPay's `mer_txnid` |
| `gatewayPageUrl`  | `payment_url`                  |
| `valId`           | `pg_txnid`                     |
| `bankTranId`      | `bank_trxid`                   |
| `cardType`        | `card_type`                    |
| `storeAmount`     | `amount_bdt`                   |
| `riskLevel`       | `risk_level`                   |
| `riskTitle`       | `risk_title`                   |
| `validationResponse` | raw Search Transaction response |
| `callbackPayload` | raw webhook/redirect POST body |

`verifySign` / `verifySignSha2` columns are SSLCommerz-specific and are left unset
for aamarPay transactions.

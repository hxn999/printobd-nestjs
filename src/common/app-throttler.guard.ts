import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { PAYMENT_CALLBACK_PATHS } from '../payments/payment-callback.paths';

/**
 * The global rate limiter, with one exception to how it identifies a caller.
 *
 * Everything is throttled per IP, which is the right key when the caller is a
 * browser. It is the wrong key for `POST /payments/{success,fail,cancel,ipn}`,
 * and wrong in both directions (docs/lifecycle-hardening.md #8):
 *
 * - **Too loose.** Those four routes are unauthenticated and CSRF-exempt by
 *   design, and each hit on a real `tran_id` makes the server block on a
 *   10-second outbound gateway lookup (`AamarPayProvider.SEARCH_TIMEOUT_MS`).
 *   `settleAndRedirect` puts `tran_id` in the redirect query string, so every
 *   customer knows a valid one. 100/min per IP is 100 held connections.
 *
 * - **Too tight.** aamarPay's IPNs all originate from a handful of gateway
 *   hosts and therefore *share one bucket*. At volume, legitimate IPNs get
 *   429'd — and a throttled IPN lands in exactly the "no callback arrived" case
 *   the sweep (#2) then has to clean up. Penalising the gateway for being one
 *   host makes the system slower to settle real payments.
 *
 * Keying those routes on the transaction instead fixes both: one settlement
 * attempt per transaction per window bounds the amplification, while aamarPay
 * may notify about as many *different* transactions as it likes.
 *
 * A callback that carries no transaction id falls back to the IP. It cannot
 * cause a gateway lookup — `PaymentsController` rejects it before
 * `validateAndFinalize` — but it is still a request, and something with no
 * identity at all must not be unlimited.
 */
@Injectable()
export class AppThrottlerGuard extends ThrottlerGuard {
  protected async getTracker(req: Record<string, any>): Promise<string> {
    if (!PAYMENT_CALLBACK_PATHS.has(req.path as string)) {
      return super.getTracker(req);
    }

    // Same two field names, same coercion, and the same query-or-body merge as
    // PaymentsController#extractTranId / #mergeCallbackFields: aamarPay calls it
    // `mer_txnid` everywhere except the initiate request, form fields can arrive
    // as a one-element array, and the cancel/fail legs come back as a GET whose
    // fields are in the query string rather than a body. Reading only the body
    // would key every one of those on the IP — i.e. on the small set of gateway
    // hosts — which is the shared-bucket problem described above.
    const fields = {
      ...((req.query ?? {}) as Record<string, unknown>),
      ...((req.body ?? {}) as Record<string, unknown>),
    };

    for (const raw of [fields.mer_txnid, fields.tran_id]) {
      const value = Array.isArray(raw) && raw.length === 1 ? raw[0] : raw;

      if (typeof value === 'string' && value.trim() !== '') {
        return `tran:${value.trim()}`;
      }
      if (typeof value === 'number' && Number.isFinite(value)) {
        return `tran:${value}`;
      }
    }

    return super.getTracker(req);
  }
}

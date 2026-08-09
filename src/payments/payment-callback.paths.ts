import { withApiPrefix } from '../common/api-prefix';

/**
 * The four unauthenticated routes aamarPay drives.
 *
 * Lives in its own file, away from the controller, because two pieces of
 * middleware need the list and neither may import the controller: `csrf.ts`
 * exempts them from token checks, and `AppThrottlerGuard` keys them on the
 * transaction rather than the IP (docs/lifecycle-hardening.md #8).
 *
 * These are compared against `req.path`, so they carry the global prefix (#36) —
 * `withApiPrefix` is what keeps them in step with `main.ts`. Getting that wrong
 * once meant every aamarPay callback was refused as an invalid CSRF token; see
 * `common/api-prefix.ts`.
 */
export const PAYMENT_CALLBACK_PATHS = new Set(
  ['/payments/success', '/payments/fail', '/payments/cancel', '/payments/ipn'].map(
    withApiPrefix,
  ),
);

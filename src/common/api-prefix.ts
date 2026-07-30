/**
 * The global route prefix (docs/hardening-plan.md #36), in one place.
 *
 * It lives here rather than as a literal in `main.ts` because two things need
 * to agree on it, and when they silently disagreed the result was a production
 * outage: `setGlobalPrefix('api')` moved every route to `/api/...`, but
 * `csrf.ts` still matched its exemption list against the unprefixed
 * `/payments/ipn`. aamarPay's callbacks stopped matching, so every gateway
 * callback was rejected as a CSRF failure and no payment could settle. Nest
 * applies the prefix to `MiddlewareConsumer.forRoutes` paths for you
 * (route-info-path-extractor), but anything reading `req.path` by hand — like
 * a `skipCsrfProtection` predicate — has to add it itself.
 *
 * `/health` is deliberately excluded from the prefix in `main.ts`, since
 * container and load-balancer health checks hit it unprefixed by convention.
 */
export const API_PREFIX = 'api';

/** Prefixes a controller-relative path, e.g. `/payments/ipn` -> `/api/payments/ipn`. */
export function withApiPrefix(path: string): string {
  return `/${API_PREFIX}${path}`;
}

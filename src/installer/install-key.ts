import { timingSafeEqual } from 'crypto';
import { Request } from 'express';

/**
 * Where the install key may arrive, in the order it is looked for.
 *
 * **First one present wins**, and that ordering is the point: a caller who sends
 * a malformed `Authorization` header is told the key is wrong rather than
 * silently falling through to a `?key=` that happens to be right. Copied from
 * the reference implementation, print-client/tools/fakebackend/installer.go.
 *
 * Returns `null` when no transport carried a key at all — "no key" and "wrong
 * key" are different refusals, because the first is usually a forgotten `-H` and
 * the second is usually a typo or a rotation nobody was told about.
 */
export function presentedInstallKey(req: Request): string | null {
  const header = req.headers['x-install-key'];
  const direct = Array.isArray(header) ? header[0] : header;
  if (direct) return direct;

  const authorization = req.headers.authorization;
  if (authorization) {
    // Present but not a bearer token: an empty key, not a fall-through. This is
    // the `Authorization: Basic ...` case in the contract's test suite.
    return authorization.startsWith('Bearer ')
      ? authorization.slice('Bearer '.length).trim()
      : '';
  }

  // Lands in access logs, which is why it is last and why the docs say so. The
  // access-log formatter scrubs `key` (see the note in installer-endpoint.md).
  const query = req.query?.key;
  const fromQuery = Array.isArray(query) ? query[0] : query;
  if (typeof fromQuery === 'string' && fromQuery !== '') return fromQuery;

  return null;
}

/**
 * Constant-time comparison against `PRINTO_INSTALL_KEY`.
 *
 * The length check is separate because `timingSafeEqual` throws on mismatched
 * buffer lengths, so it has to happen first either way; leaking the length is
 * acceptable because a key's length is not the secret. Same shape as
 * devices/release-registry-token.guard.ts — same problem, same answer.
 *
 * An unset or empty expected key returns false. env.validation.ts requires the
 * variable at boot, so an empty value here means someone edited the environment
 * of a running container, and the safe reading of that is "refuse", not "let
 * everyone in".
 */
export function matchesInstallKey(
  presented: string,
  expected = process.env.PRINTO_INSTALL_KEY?.trim() ?? '',
): boolean {
  if (!expected) return false;

  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Best-effort client address for the failed-attempt counter.
 *
 * `req.ips` is populated only when Express is told to trust a proxy; behind the
 * ALB without that setting every request would otherwise share one key, so both
 * are consulted. A missing address collapses to a single shared bucket, which
 * throttles more aggressively rather than less — the safe direction.
 */
export function clientAddress(req: Request): string {
  return req.ips?.[0] ?? req.ip ?? 'unknown';
}

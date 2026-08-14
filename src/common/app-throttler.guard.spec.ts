import { AppThrottlerGuard } from './app-throttler.guard';
import { withApiPrefix } from './api-prefix';

/**
 * docs/lifecycle-hardening.md #8.
 *
 * The four aamarPay callback routes are keyed on the transaction rather than the
 * caller's IP, because per-IP is wrong in both directions there: it lets one
 * customer replay a `tran_id` they can read off their own redirect URL into a
 * hundred 10-second gateway lookups, and it lumps every IPN aamarPay sends into
 * one bucket because they all come from a handful of gateway hosts.
 */
describe('AppThrottlerGuard', () => {
  // `getTracker` is protected; what it returns is the whole point of the class.
  // Called on the prototype so the `super.getTracker` fallback resolves to
  // ThrottlerGuard's real IP-based implementation rather than a stand-in — the
  // fallback is half the behaviour under test.
  const track = (req: any): Promise<string> =>
    (AppThrottlerGuard.prototype as any).getTracker.call(
      AppThrottlerGuard.prototype,
      req,
    );

  const callback = withApiPrefix('/payments/ipn');

  it('keys a callback on the transaction, not the caller', async () => {
    await expect(
      track({ path: callback, ip: '1.2.3.4', body: { mer_txnid: 'TRAN1' } }),
    ).resolves.toBe('tran:TRAN1');
  });

  it('reads aamarPay\'s field name in preference to the initiate one', async () => {
    // Every response and callback renames `tran_id` to `mer_txnid`; reading the
    // wrong one is what broke every callback once already.
    await expect(
      track({
        path: callback,
        ip: '1.2.3.4',
        body: { mer_txnid: 'REAL', tran_id: 'OTHER' },
      }),
    ).resolves.toBe('tran:REAL');
  });

  it('unwraps the one-element array a form field arrives as', async () => {
    await expect(
      track({ path: callback, ip: '1.2.3.4', body: { mer_txnid: ['TRAN1'] } }),
    ).resolves.toBe('tran:TRAN1');
  });

  it('coerces a numeric id, which would otherwise key as nothing', async () => {
    await expect(
      track({ path: callback, ip: '1.2.3.4', body: { tran_id: 90210 } }),
    ).resolves.toBe('tran:90210');
  });

  it('lets two different transactions through independently', async () => {
    const a = await track({ path: callback, ip: '1.1.1.1', body: { mer_txnid: 'A' } });
    const b = await track({ path: callback, ip: '1.1.1.1', body: { mer_txnid: 'B' } });

    // Same host — aamarPay — must not throttle itself by notifying about two
    // different payments.
    expect(a).not.toBe(b);
  });

  it('falls back to the IP for a callback that names no transaction', async () => {
    await expect(
      track({ path: callback, ip: '1.2.3.4', body: { pay_status: 'x' } }),
    ).resolves.toBe('1.2.3.4');
  });

  it('falls back to the IP when the body is absent entirely', async () => {
    await expect(
      track({ path: callback, ip: '1.2.3.4' }),
    ).resolves.toBe('1.2.3.4');
  });

  it('keys the GET return leg on the transaction in its query string', async () => {
    // aamarPay returns a cancelled or declined customer with a browser redirect,
    // so `/payments/cancel` and `/payments/fail` are reached as a GET with the
    // fields in the query and no body at all. Keying those on the IP would put
    // every cancel from behind one NAT — or every gateway host — in one bucket.
    await expect(
      track({
        path: withApiPrefix('/payments/cancel'),
        ip: '1.2.3.4',
        query: { mer_txnid: 'TRAN1' },
      }),
    ).resolves.toBe('tran:TRAN1');
  });

  it('lets the body win over the query when a callback carries both', async () => {
    await expect(
      track({
        path: callback,
        ip: '1.2.3.4',
        query: { mer_txnid: 'QUERY' },
        body: { mer_txnid: 'BODY' },
      }),
    ).resolves.toBe('tran:BODY');
  });

  it('leaves every other route on the IP, transaction id or not', async () => {
    // A `mer_txnid` in the body of an unrelated route must not become a way to
    // pick your own throttle bucket.
    await expect(
      track({
        path: withApiPrefix('/print-order'),
        ip: '1.2.3.4',
        body: { mer_txnid: 'TRAN1' },
      }),
    ).resolves.toBe('1.2.3.4');
  });
});

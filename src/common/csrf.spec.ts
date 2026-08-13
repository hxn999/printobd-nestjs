import { doubleCsrfProtection, generateCsrfToken } from './csrf';
import { SESSION_ID_COOKIE } from './session-id';

process.env.CSRF_SECRET = 'x'.repeat(48);

function makeReq(overrides: Partial<any> = {}): any {
  return {
    method: 'POST',
    path: '/print-order',
    cookies: {},
    headers: {},
    ...overrides,
  };
}

function makeRes(): any {
  const cookies: Record<string, string> = {};
  return {
    cookie: jest.fn((name: string, value: string) => {
      cookies[name] = value;
    }),
    _cookies: cookies,
  };
}

describe('csrf', () => {
  it('accepts a request carrying the token it was issued, matching cookie', () => {
    const genReq = makeReq({ method: 'GET' });
    const res = makeRes();
    const token = generateCsrfToken(genReq, res);

    const protectedReq = makeReq({
      cookies: { csrfToken: res._cookies.csrfToken },
      headers: { 'x-csrf-token': token },
    });
    const next = jest.fn();
    doubleCsrfProtection(protectedReq, {} as any, next);

    expect(next).toHaveBeenCalledWith();
  });

  it('rejects a request with no token at all', () => {
    const req = makeReq();
    const next = jest.fn();
    doubleCsrfProtection(req, {} as any, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 403 }));
  });

  it('rejects a token minted under a different identity cookie', () => {
    const genReq = makeReq({
      method: 'GET',
      cookies: { [SESSION_ID_COOKIE]: 'session-a' },
    });
    const res = makeRes();
    const token = generateCsrfToken(genReq, res);

    // Same cookie value, but the caller now presents a different identity —
    // e.g. the cookie the token was bound to belongs to another session.
    const protectedReq = makeReq({
      cookies: {
        csrfToken: res._cookies.csrfToken,
        [SESSION_ID_COOKIE]: 'session-b',
      },
      headers: { 'x-csrf-token': token },
    });
    const next = jest.fn();
    doubleCsrfProtection(protectedReq, {} as any, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 403 }));
  });

  // THE REGRESSION. The identifier used to be the `accessToken` cookie, which
  // carries a real browser expiry — so after 15 idle minutes the browser drops
  // it, the identifier silently becomes `''`, and every CSRF token the client
  // held stopped validating. The first request to hit that was `/auth/refresh`,
  // the one request that exists to run without a live access token, and it was
  // answered 403 before the controller ran. Net effect: the dashboard forced a
  // full re-login every 15 minutes while a perfectly valid refresh token sat
  // unread in the database.
  it('still accepts a token after the access-token cookie has expired', () => {
    const genReq = makeReq({
      method: 'GET',
      cookies: { [SESSION_ID_COOKIE]: 'session-a', accessToken: 'jwt-a' },
    });
    const res = makeRes();
    const token = generateCsrfToken(genReq, res);

    // Fifteen minutes later: the browser has dropped `accessToken` on its own.
    // Nothing about the session changed, so the token must still validate.
    const protectedReq = makeReq({
      cookies: {
        csrfToken: res._cookies.csrfToken,
        [SESSION_ID_COOKIE]: 'session-a',
      },
      headers: { 'x-csrf-token': token },
    });
    const next = jest.fn();
    doubleCsrfProtection(protectedReq, {} as any, next);

    expect(next).toHaveBeenCalledWith();
  });

  // The same bug's second half: a successful refresh mints a *new* access
  // token, so even once refresh itself got through, the identifier changed
  // again and the caller's next mutating request 403'd.
  it('still accepts a token after the access token has been rotated', () => {
    const genReq = makeReq({
      method: 'GET',
      cookies: { [SESSION_ID_COOKIE]: 'session-a', accessToken: 'jwt-a' },
    });
    const res = makeRes();
    const token = generateCsrfToken(genReq, res);

    const protectedReq = makeReq({
      cookies: {
        csrfToken: res._cookies.csrfToken,
        [SESSION_ID_COOKIE]: 'session-a',
        accessToken: 'jwt-b-after-refresh',
      },
      headers: { 'x-csrf-token': token },
    });
    const next = jest.fn();
    doubleCsrfProtection(protectedReq, {} as any, next);

    expect(next).toHaveBeenCalledWith();
  });

  // Signing in *must* change the identifier, or a token minted under an
  // identity an attacker fixed survives into the authenticated session.
  it('rejects a guest token once the caller has signed in', () => {
    const genReq = makeReq({ method: 'GET', cookies: { anonId: 'guest-a' } });
    const res = makeRes();
    const token = generateCsrfToken(genReq, res);

    const protectedReq = makeReq({
      cookies: {
        csrfToken: res._cookies.csrfToken,
        anonId: 'guest-a',
        [SESSION_ID_COOKIE]: 'session-a',
      },
      headers: { 'x-csrf-token': token },
    });
    const next = jest.fn();
    doubleCsrfProtection(protectedReq, {} as any, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 403 }));
  });

  // The second lock on the same failure: even a client that has lost its CSRF
  // token entirely must be able to recover its session rather than being sent
  // back to the login screen. Safe because the route authenticates with the
  // httpOnly, single-use, bcrypt-hashed refresh token — see csrf.ts.
  it('exempts POST /api/auth/refresh so session recovery cannot be blocked', () => {
    const req = makeReq({ path: '/api/auth/refresh' });
    const next = jest.fn();
    doubleCsrfProtection(req, {} as any, next);

    expect(next).toHaveBeenCalledWith();
  });

  it.each(['/api/auth/login', '/api/auth/logout'])(
    'does not exempt %s, which needs no token the client could have lost',
    (path) => {
      const req = makeReq({ path });
      const next = jest.fn();
      doubleCsrfProtection(req, {} as any, next);

      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({ status: 403 }),
      );
    },
  );

  it('does not exempt the unprefixed /auth/refresh, which is not a real route', () => {
    const req = makeReq({ path: '/auth/refresh' });
    const next = jest.fn();
    doubleCsrfProtection(req, {} as any, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 403 }));
  });

  it('lets GET/HEAD/OPTIONS through without a token', () => {
    const req = makeReq({ method: 'GET' });
    const next = jest.fn();
    doubleCsrfProtection(req, {} as any, next);

    expect(next).toHaveBeenCalledWith();
  });

  // These carry the global prefix (#36) because `req.path` does. They were
  // written without it, and passed, while every real aamarPay callback was
  // being rejected as `invalid csrf token` — the exemption list and the test
  // agreed with each other and neither agreed with the router. The literal
  // '/api/...' below is deliberate: deriving it from withApiPrefix() would
  // restore exactly that circularity. test/smoke.e2e-spec.ts pins it against
  // a running container, which is the check that cannot be fooled this way.
  it.each([
    '/api/payments/success',
    '/api/payments/fail',
    '/api/payments/cancel',
    '/api/payments/ipn',
  ])('exempts the gateway callback route %s from CSRF checks', (path) => {
    const req = makeReq({ path });
    const next = jest.fn();
    doubleCsrfProtection(req, {} as any, next);

    expect(next).toHaveBeenCalledWith();
  });

  it.each([
    '/payments/success',
    '/payments/fail',
    '/payments/cancel',
    '/payments/ipn',
  ])('does not exempt the unprefixed %s, which is not a real route', (path) => {
    const req = makeReq({ path });
    const next = jest.fn();
    doubleCsrfProtection(req, {} as any, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 403 }));
  });

  it('does not exempt a route that merely starts with a similar path', () => {
    // Guards against a future route like /api/payments/failsafe accidentally
    // matching the /api/payments/fail prefix.
    const req = makeReq({ path: '/api/payments/failsafe' });
    const next = jest.fn();
    doubleCsrfProtection(req, {} as any, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 403 }));
  });

  it('GET /csrf-token self-heals when the identity cookie changes', () => {
    const firstReq = makeReq({
      method: 'GET',
      cookies: { [SESSION_ID_COOKIE]: 'session-a' },
    });
    const res1 = makeRes();
    const firstToken = generateCsrfToken(firstReq, res1);

    // Same request pattern used for a re-fetch, but the identity cookie has
    // changed (a fresh sign-in mints a new `sid`) and the old csrfToken cookie
    // is still present — GET /csrf-token must mint a fresh, working token
    // rather than handing back one that will fail validation.
    const secondReq = makeReq({
      method: 'GET',
      cookies: {
        [SESSION_ID_COOKIE]: 'session-b',
        csrfToken: res1._cookies.csrfToken,
      },
    });
    const res2 = makeRes();
    const secondToken = generateCsrfToken(secondReq, res2);

    expect(secondToken).not.toBe(firstToken);

    const protectedReq = makeReq({
      cookies: {
        [SESSION_ID_COOKIE]: 'session-b',
        csrfToken: res2._cookies.csrfToken,
      },
      headers: { 'x-csrf-token': secondToken },
    });
    const next = jest.fn();
    doubleCsrfProtection(protectedReq, {} as any, next);

    expect(next).toHaveBeenCalledWith();
  });
});

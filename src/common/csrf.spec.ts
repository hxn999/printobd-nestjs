import { doubleCsrfProtection, generateCsrfToken } from './csrf';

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
      cookies: { accessToken: 'user-a-token' },
    });
    const res = makeRes();
    const token = generateCsrfToken(genReq, res);

    // Same cookie value, but the caller now presents a different identity —
    // e.g. the cookie the token was bound to belongs to another session.
    const protectedReq = makeReq({
      cookies: {
        csrfToken: res._cookies.csrfToken,
        accessToken: 'user-b-token',
      },
      headers: { 'x-csrf-token': token },
    });
    const next = jest.fn();
    doubleCsrfProtection(protectedReq, {} as any, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 403 }));
  });

  it('lets GET/HEAD/OPTIONS through without a token', () => {
    const req = makeReq({ method: 'GET' });
    const next = jest.fn();
    doubleCsrfProtection(req, {} as any, next);

    expect(next).toHaveBeenCalledWith();
  });

  it.each([
    '/payments/success',
    '/payments/fail',
    '/payments/cancel',
    '/payments/ipn',
  ])('exempts the gateway callback route %s from CSRF checks', (path) => {
    const req = makeReq({ path });
    const next = jest.fn();
    doubleCsrfProtection(req, {} as any, next);

    expect(next).toHaveBeenCalledWith();
  });

  it('does not exempt a route that merely starts with a similar path', () => {
    // Guards against a future route like /payments/failsafe accidentally
    // matching the /payments/fail prefix.
    const req = makeReq({ path: '/payments/failsafe' });
    const next = jest.fn();
    doubleCsrfProtection(req, {} as any, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 403 }));
  });

  it('GET /csrf-token self-heals when the identity cookie changes', () => {
    const firstReq = makeReq({
      method: 'GET',
      cookies: { accessToken: 'user-a-token' },
    });
    const res1 = makeRes();
    const firstToken = generateCsrfToken(firstReq, res1);

    // Same request pattern used for a re-fetch, but the identity cookie
    // (e.g. a rotated accessToken) has changed and the old csrfToken cookie
    // is still present — GET /csrf-token must mint a fresh, working token
    // rather than handing back one that will fail validation.
    const secondReq = makeReq({
      method: 'GET',
      cookies: {
        accessToken: 'user-b-token',
        csrfToken: res1._cookies.csrfToken,
      },
    });
    const res2 = makeRes();
    const secondToken = generateCsrfToken(secondReq, res2);

    expect(secondToken).not.toBe(firstToken);

    const protectedReq = makeReq({
      cookies: {
        accessToken: 'user-b-token',
        csrfToken: res2._cookies.csrfToken,
      },
      headers: { 'x-csrf-token': secondToken },
    });
    const next = jest.fn();
    doubleCsrfProtection(protectedReq, {} as any, next);

    expect(next).toHaveBeenCalledWith();
  });
});

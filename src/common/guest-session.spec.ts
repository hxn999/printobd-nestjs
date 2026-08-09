import { Logger, RequestMethod } from '@nestjs/common';
import {
  GUEST_SESSION_COOKIE,
  GUEST_SESSION_ROUTES,
  anonIdFingerprint,
  generateAnonId,
  guestSessionCookieOptions,
  isServerIssuedAnonId,
} from './guest-session';
import { GuestSessionMiddleware } from './guest-session.middleware';
import { CSRF_EXEMPT_PATHS } from './csrf';
import { API_PREFIX } from './api-prefix';

/**
 * Guards docs/hardening-plan.md #7. The guest identity used to be a
 * client-supplied `anonId` travelling in request bodies and `?anonId=` query
 * strings, with no guard on the routes that read it — so guessing one read
 * somebody else's orders and documents.
 */
describe('guest session', () => {
  const ORIGINAL_ENV = process.env.NODE_ENV;

  afterEach(() => {
    process.env.NODE_ENV = ORIGINAL_ENV;
    delete process.env.COOKIE_DOMAIN;
  });

  describe('generateAnonId', () => {
    it('mints 256 bits of entropy, url-safe', () => {
      const id = generateAnonId();

      expect(id).toHaveLength(43); // 32 bytes, base64url, unpadded
      expect(id).toMatch(/^[A-Za-z0-9_-]+$/);
    });

    it('does not repeat', () => {
      const ids = new Set(Array.from({ length: 500 }, generateAnonId));
      expect(ids.size).toBe(500);
    });

    it('produces values it accepts back', () => {
      expect(isServerIssuedAnonId(generateAnonId())).toBe(true);
    });
  });

  describe('isServerIssuedAnonId', () => {
    // Everything a caller could plausibly hand us that is *not* a 256-bit id.
    // A short or structured value is the guessable case that #7 is about — the
    // old ids were client-generated UUIDs and worse.
    it.each([
      ['a UUID, the old client-generated shape', '3f1a0c8e-1c2b-4a1f-9f2e-7b1c2d3e4f50'],
      ['a sequential id', '1'],
      ['an empty string', ''],
      ['whitespace', '   '],
      ['one character short', 'a'.repeat(42)],
      ['one character long', 'a'.repeat(44)],
      ['base64 padding', `${'a'.repeat(42)}=`],
      ['a path separator', `${'a'.repeat(42)}/`],
      ['a newline smuggled in', `${'a'.repeat(42)}\n`],
    ])('rejects %s', (_label, value) => {
      expect(isServerIssuedAnonId(value)).toBe(false);
    });

    it.each([[undefined], [null], [42], [{}], [['x']]])(
      'rejects the non-string %p',
      (value) => {
        expect(isServerIssuedAnonId(value)).toBe(false);
      },
    );
  });

  describe('cookie options', () => {
    it('is httpOnly in every environment — script must never read it', () => {
      process.env.NODE_ENV = 'development';
      expect(guestSessionCookieOptions().httpOnly).toBe(true);

      process.env.NODE_ENV = 'production';
      expect(guestSessionCookieOptions().httpOnly).toBe(true);
    });

    it('is secure and same-site in production', () => {
      process.env.NODE_ENV = 'production';
      const options = guestSessionCookieOptions();

      expect(options.secure).toBe(true);
      expect(options.sameSite).toBe('lax');
    });

    it('takes its domain from COOKIE_DOMAIN rather than hardcoding one', () => {
      process.env.NODE_ENV = 'production';
      process.env.COOKIE_DOMAIN = '.printobd.com';

      expect(guestSessionCookieOptions().domain).toBe('.printobd.com');
    });

    it('sets no domain when COOKIE_DOMAIN is unset, regardless of NODE_ENV', () => {
      process.env.NODE_ENV = 'development';
      delete process.env.COOKIE_DOMAIN;

      expect(guestSessionCookieOptions().domain).toBeUndefined();
    });

    it('applies COOKIE_DOMAIN outside production too — a deployed dev stack (real HTTPS, real subdomains) needs it just as much as prod (#27)', () => {
      process.env.NODE_ENV = 'development';
      process.env.COOKIE_DOMAIN = '.printobd.com';

      const options = guestSessionCookieOptions();
      expect(options.domain).toBe('.printobd.com');
      expect(options.secure).toBe(true);
    });
  });

  describe('GuestSessionMiddleware', () => {
    const middleware = new GuestSessionMiddleware();

    const run = (cookies: any, overrides: any = {}) => {
      const req: any = {
        cookies,
        method: 'POST',
        originalUrl: '/api/print-order',
        headers: {},
        ...overrides,
      };
      const res: any = { cookie: jest.fn() };
      const next = jest.fn();
      middleware.use(req, res, next);
      return { req, res, next };
    };

    it('issues a session to a first-time visitor', () => {
      const { req, res, next } = run({});

      expect(res.cookie).toHaveBeenCalledTimes(1);
      const [name, value, options] = res.cookie.mock.calls[0];
      expect(name).toBe(GUEST_SESSION_COOKIE);
      expect(isServerIssuedAnonId(value)).toBe(true);
      expect(options.httpOnly).toBe(true);
      // The handler for *this* request must see the id the response is setting.
      expect(req.cookies[GUEST_SESSION_COOKIE]).toBe(value);
      expect(next).toHaveBeenCalled();
    });

    it('leaves an existing server-issued session alone', () => {
      const existing = generateAnonId();
      const { req, res } = run({ [GUEST_SESSION_COOKIE]: existing });

      expect(res.cookie).not.toHaveBeenCalled();
      expect(req.cookies[GUEST_SESSION_COOKIE]).toBe(existing);
    });

    it('replaces a value that is not in the server-issued shape', () => {
      // A legacy client-generated id, or an attacker planting a guessed one.
      const { req, res } = run({ [GUEST_SESSION_COOKIE]: 'guest-123' });

      expect(res.cookie).toHaveBeenCalledTimes(1);
      expect(req.cookies[GUEST_SESSION_COOKIE]).not.toBe('guest-123');
      expect(isServerIssuedAnonId(req.cookies[GUEST_SESSION_COOKIE])).toBe(true);
    });

    it('survives a request with no cookies parsed at all', () => {
      const { req, next } = run(undefined);

      expect(isServerIssuedAnonId(req.cookies[GUEST_SESSION_COOKIE])).toBe(true);
      expect(next).toHaveBeenCalled();
    });

    /**
     * A mint is a session boundary — every one of them is a guest who is about
     * to start from scratch — so each needs a line naming the endpoint that did
     * it and why. That is the evidence the /payments/success rotation left none
     * of: nothing in the response body changed, so only a log or the mount list
     * could have shown it.
     */
    describe('logging', () => {
      const captureMint = (cookies: any, overrides: any = {}) => {
        const log = jest
          .spyOn(Logger.prototype, 'log')
          .mockImplementation(() => {});
        try {
          run(cookies, overrides);
          expect(log).toHaveBeenCalledTimes(1);
          return String(log.mock.calls[0][0]);
        } finally {
          log.mockRestore();
        }
      };

      it('names the endpoint that minted and why', () => {
        const line = captureMint(
          {},
          { method: 'POST', originalUrl: '/api/file-process/status' },
        );

        expect(line).toContain('POST /api/file-process/status');
        expect(line).toContain('no anonId cookie presented');
      });

      it('reports a rejected value by length, never verbatim', () => {
        // It is attacker-controlled, and a legacy id is still someone's session.
        const line = captureMint({ [GUEST_SESSION_COOKIE]: 'guest-123' });

        expect(line).not.toContain('guest-123');
        expect(line).toContain('9 chars');
      });

      it('never writes the minted id itself — only its fingerprint', () => {
        const log = jest
          .spyOn(Logger.prototype, 'log')
          .mockImplementation(() => {});
        const { req } = run({});
        const line = String(log.mock.calls[0][0]);
        log.mockRestore();

        const minted = req.cookies[GUEST_SESSION_COOKIE];
        expect(line).not.toContain(minted);
        expect(line).toContain(anonIdFingerprint(minted));
      });

      it('records the request context that explains a surprise mint', () => {
        const line = captureMint(
          { accessToken: 'jwt', csrfToken: 'tok' },
          { headers: { 'sec-fetch-site': 'cross-site' } },
        );

        // Names only — a cookie jar is a pile of credentials.
        expect(line).toContain('accessToken');
        expect(line).not.toContain('jwt');
        expect(line).toContain('cross-site');
      });

      it('stays quiet at log level for a returning guest', () => {
        const log = jest
          .spyOn(Logger.prototype, 'log')
          .mockImplementation(() => {});
        const debug = jest
          .spyOn(Logger.prototype, 'debug')
          .mockImplementation(() => {});

        run({ [GUEST_SESSION_COOKIE]: generateAnonId() });

        expect(log).not.toHaveBeenCalled();
        expect(debug).toHaveBeenCalledTimes(1);

        log.mockRestore();
        debug.mockRestore();
      });
    });
  });

  describe('anonIdFingerprint', () => {
    it('is stable for the same id and different for another', () => {
      const a = generateAnonId();
      const b = generateAnonId();

      expect(anonIdFingerprint(a)).toBe(anonIdFingerprint(a));
      expect(anonIdFingerprint(a)).not.toBe(anonIdFingerprint(b));
    });

    it('does not leak the id it names', () => {
      const id = generateAnonId();
      const fingerprint = anonIdFingerprint(id);

      expect(fingerprint).toHaveLength(8);
      expect(id).not.toContain(fingerprint);
    });

    it.each([[undefined], [null], [''], [42]])('renders %p as none', (value) => {
      expect(anonIdFingerprint(value)).toBe('none');
    });
  });

  /**
   * Where the middleware is mounted is a security property, not wiring taste.
   *
   * Mounting it on the whole `payments` group meant aamarPay's cross-site POST
   * to /payments/success — which carries no cookies, because the guest cookie is
   * SameSite=Lax — minted a fresh id and returned it on the 302 the browser then
   * followed. Paying rotated the payer's own session: the order kept the old
   * anonId, so `my-prints` was empty, and neither a retry nor a later sign-in
   * (GuestClaimService) could ever find it again.
   */
  describe('GUEST_SESSION_ROUTES', () => {
    /** Nest's own semantics: a bare group string covers everything beneath it. */
    const matches = (path: string) =>
      GUEST_SESSION_ROUTES.some((route) => {
        const entry = typeof route === 'string' ? route : route.path;
        const normalised = entry.replace(/^\//, '');
        return path === normalised || path.startsWith(`${normalised}/`);
      });

    it('covers the routes a guest can own', () => {
      expect(matches('file-process')).toBe(true);
      expect(matches('file-process/status')).toBe(true);
      expect(matches('print/mine')).toBe(true);
      expect(matches('print-order/my-prints')).toBe(true);
    });

    it('covers payments/init — the one payments route that reads @Owner()', () => {
      expect(matches('payments/init')).toBe(true);

      // Scoped to POST as well, since that is the only method init answers.
      const init = GUEST_SESSION_ROUTES.find(
        (route) => typeof route !== 'string' && route.path === 'payments/init',
      );
      expect(init).toBeDefined();
      expect((init as any).method).toBe(RequestMethod.POST);
    });

    it('does not mount the whole payments group — that is the regression', () => {
      expect(GUEST_SESSION_ROUTES).not.toContain('payments');
    });

    /**
     * Tied to the CSRF list rather than to a hardcoded copy of it: both lists
     * exist for the same reason (these routes arrive with no cookies at all), so
     * a route added to one must never be silently missing from the other.
     */
    it('mints on no payments route that is CSRF-exempt for being cookie-less', () => {
      const callbacks = [...CSRF_EXEMPT_PATHS]
        .filter((path) => path.startsWith(`/${API_PREFIX}/payments/`))
        .map((path) => path.slice(`/${API_PREFIX}/`.length));

      // Guards the guard: if the CSRF list ever stops naming them, this test
      // would pass vacuously.
      expect(callbacks).toEqual(
        expect.arrayContaining([
          'payments/success',
          'payments/fail',
          'payments/cancel',
          'payments/ipn',
        ]),
      );

      for (const path of callbacks) {
        expect([path, matches(path)]).toEqual([path, false]);
      }
    });
  });
});

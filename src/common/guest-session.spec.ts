import {
  GUEST_SESSION_COOKIE,
  generateAnonId,
  guestSessionCookieOptions,
  isServerIssuedAnonId,
} from './guest-session';
import { GuestSessionMiddleware } from './guest-session.middleware';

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

    const run = (cookies: any) => {
      const req: any = { cookies };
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
  });
});

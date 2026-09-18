import * as crypto from 'crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { AuthService } from './auth.service';
import { JwtService } from '@nestjs/jwt';
import { RefreshTokenService } from './refreshToken.service';
import { ConfigService } from '@nestjs/config';
import { UserService } from '../user/user.service';
import { PrismaService } from '../prisma/prisma.service';
import { MailService } from '../mail/mail.service';
import { GuestClaimService } from '../common/guest-claim.service';
import { SESSION_ID_COOKIE } from '../common/session-id';
import {
  BadRequestException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';

jest.mock('bcrypt', () => ({
  compare: jest.fn(),
  hash: jest.fn(),
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const bcrypt = require('bcrypt') as {
  compare: jest.Mock;
  hash: jest.Mock;
};

// A single shared `verifyIdToken` mock across every `new OAuth2Client(...)`
// call, since AuthService builds its own client in the constructor and each
// test needs to reach the one belonging to its own service instance.
jest.mock('google-auth-library', () => {
  const verifyIdToken = jest.fn();
  return {
    OAuth2Client: jest.fn().mockImplementation(() => ({ verifyIdToken })),
  };
});

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { OAuth2Client } = require('google-auth-library') as {
  OAuth2Client: jest.Mock;
};
const lastGoogleClient = () =>
  OAuth2Client.mock.results[OAuth2Client.mock.results.length - 1].value as {
    verifyIdToken: jest.Mock;
  };

describe('AuthService', () => {
  let service: AuthService;

  const mockUser = {
    id: 1,
    email: 'user@example.com',
    fullName: 'Test User',
    isActive: true,
    password: 'hashed-password',
  } as any;

  const userService = {
    findOne: jest.fn(),
    findByEmail: jest.fn(),
    findOneWithPassword: jest.fn(),
    getUserRoles: jest.fn(),
    getUserPermissions: jest.fn(),
    findOneWithRolesAndPermissions: jest.fn(),
    update: jest.fn(),
    setPasswordHash: jest.fn(),
    recordFailedLogin: jest.fn(),
    resetFailedLogins: jest.fn(),
    findOrCreateByGoogle: jest.fn(),
  };

  // `decode` feeds accessTokenCookieExpiry: the cookie's browser lifetime is
  // read off the token that was just signed rather than hardcoded, so the two
  // can never drift apart (they did, at 15 minutes flat vs JWT_EXPIRATION_TIME).
  const ACCESS_TOKEN_EXP_SECONDS = Math.floor(Date.now() / 1000) + 900;
  const jwtService = {
    signAsync: jest.fn(),
    decode: jest.fn(() => ({ exp: ACCESS_TOKEN_EXP_SECONDS })),
  };

  // `validate` and `rotate` are separate halves on purpose: the refresh
  // endpoint checks the presented token, does all its fallible work, and only
  // then retires the row. See AuthService.refreshAccessToken.
  const refreshTokenService = {
    createToken: jest.fn(),
    revokeByCookieValue: jest.fn(),
    validate: jest.fn(),
    rotate: jest.fn(),
    revokeAllForUser: jest.fn(),
  };

  /** Arms a refresh that gets all the way through. */
  const armRotation = (
    cookieValue: string,
    expiresAt: Date,
    userId: number,
  ) => {
    refreshTokenService.validate.mockResolvedValue({ tokenId: 1, userId });
    refreshTokenService.rotate.mockResolvedValue({
      cookieValue,
      expiresAt,
      userId,
    });
  };

  const prisma = {
    passwordResetToken: {
      create: jest.fn(),
      findFirst: jest.fn(),
      deleteMany: jest.fn(),
    },
  };

  const mailService = { sendPasswordResetEmail: jest.fn() };

  const guestClaimService = {
    claimForUser: jest.fn().mockResolvedValue({ orders: 0, fileProcesses: 0 }),
  };

  // NODE_ENV !== 'production' keeps getCookieOptions() off the .miskbd.com domain.
  const configService = { get: jest.fn().mockReturnValue('test') };

  const makeRes = () => {
    const res: any = {};
    res.cookie = jest.fn().mockReturnValue(res);
    res.clearCookie = jest.fn().mockReturnValue(res);
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    res.send = jest.fn().mockReturnValue(res);
    return res;
  };

  /**
   * Builds an AuthService over a keyed ConfigService.
   *
   * `getCookieOptions` branches on NODE_ENV read in the *constructor*, so a
   * per-environment cookie assertion needs its own instance rather than a
   * mutated mock (#27).
   */
  const buildService = async (env: Record<string, string> = {}) => {
    const config = {
      get: jest.fn((key: string) => env[key]),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: UserService, useValue: userService },
        { provide: JwtService, useValue: jwtService },
        { provide: RefreshTokenService, useValue: refreshTokenService },
        { provide: ConfigService, useValue: config },
        { provide: PrismaService, useValue: prisma },
        { provide: GuestClaimService, useValue: guestClaimService },
        { provide: MailService, useValue: mailService },
      ],
    }).compile();
    return module.get<AuthService>(AuthService);
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    configService.get.mockReturnValue('test');

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: UserService, useValue: userService },
        { provide: JwtService, useValue: jwtService },
        { provide: RefreshTokenService, useValue: refreshTokenService },
        { provide: ConfigService, useValue: configService },
        { provide: PrismaService, useValue: prisma },
        { provide: GuestClaimService, useValue: guestClaimService },
        { provide: MailService, useValue: mailService },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('login', () => {
    it('signs a roles-bearing token and sets both cookies', async () => {
      userService.findByEmail.mockResolvedValue(mockUser);
      bcrypt.compare.mockResolvedValue(true);
      userService.getUserRoles.mockResolvedValue(['STAFF']);
      jwtService.signAsync.mockResolvedValue('access-token');
      const expiresAt = new Date(Date.now() + 60_000);
      refreshTokenService.createToken.mockResolvedValue({
        cookieValue: '1.random',
        expiresAt,
      });

      const res = makeRes();
      const result = await service.login(mockUser.email, 'password', res);

      expect(userService.findByEmail).toHaveBeenCalledWith(mockUser.email);
      expect(bcrypt.compare).toHaveBeenCalledWith(
        'password',
        mockUser.password,
      );
      expect(jwtService.signAsync).toHaveBeenCalledWith({
        id: mockUser.id,
        roles: ['STAFF'],
      });
      expect(refreshTokenService.createToken).toHaveBeenCalledWith(mockUser.id);
      expect(res.cookie).toHaveBeenCalledWith(
        'refresh_token',
        '1.random',
        expect.objectContaining({ httpOnly: true, expires: expiresAt }),
      );
      expect(res.cookie).toHaveBeenCalledWith(
        'accessToken',
        'access-token',
        expect.objectContaining({ httpOnly: true }),
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        user: { name: mockUser.fullName, email: mockUser.email },
      });
      expect(result).toBe(res);
    });

    // Both the unknown-user and wrong-password paths must be
    // indistinguishable to the caller — same exception, same message
    // (hardening-plan #19). Distinct exceptions/messages here is exactly the
    // enumeration bug being fixed.
    it('rejects an unknown email with the generic message', async () => {
      userService.findByEmail.mockResolvedValue(null);
      bcrypt.hash.mockResolvedValue('dummy-hash');
      bcrypt.compare.mockResolvedValue(false);

      await expect(service.login('no@user', 'pass', makeRes())).rejects.toThrow(
        new UnauthorizedException('Invalid credentials'),
      );
      expect(refreshTokenService.createToken).not.toHaveBeenCalled();
    });

    it('rejects a wrong password with the same generic message', async () => {
      userService.findByEmail.mockResolvedValue(mockUser);
      bcrypt.compare.mockResolvedValue(false);

      await expect(
        service.login(mockUser.email, 'wrong', makeRes()),
      ).rejects.toThrow(new UnauthorizedException('Invalid credentials'));
      expect(jwtService.signAsync).not.toHaveBeenCalled();
      expect(refreshTokenService.createToken).not.toHaveBeenCalled();
    });

    it('runs a bcrypt compare against a dummy hash for an unknown email, not a short-circuit', async () => {
      userService.findByEmail.mockResolvedValue(null);
      bcrypt.hash.mockResolvedValue('dummy-hash');
      bcrypt.compare.mockResolvedValue(false);

      await expect(service.login('no@user', 'pass', makeRes())).rejects.toThrow(
        UnauthorizedException,
      );

      // Timing equalisation only works if a compare actually runs on the
      // not-found path — asserting it was called (against something that is
      // not the real password field, which does not exist here) is what
      // pins that down.
      expect(bcrypt.compare).toHaveBeenCalledWith('pass', 'dummy-hash');
    });

    it('reuses the same dummy hash across repeated unknown-email attempts', async () => {
      userService.findByEmail.mockResolvedValue(null);
      bcrypt.hash.mockResolvedValue('dummy-hash');
      bcrypt.compare.mockResolvedValue(false);

      await expect(service.login('no@user', 'pass', makeRes())).rejects.toThrow(
        UnauthorizedException,
      );
      await expect(
        service.login('still@no.user', 'pass', makeRes()),
      ).rejects.toThrow(UnauthorizedException);

      // Built lazily once per process, not re-hashed (and therefore not
      // re-costing ~60ms) on every failed attempt.
      expect(bcrypt.hash).toHaveBeenCalledTimes(1);
    });

    it('wraps an unexpected failure without leaking its message', async () => {
      userService.findByEmail.mockRejectedValue(
        new Error('connection reset by peer'),
      );

      await expect(
        service.login(mockUser.email, 'pass', makeRes()),
      ).rejects.toThrow(new BadRequestException('Login failed'));
    });

    // hardening-plan #20: a deactivated account must not be able to sign in,
    // even with the correct password.
    it('rejects a deactivated user after the password already matched', async () => {
      userService.findByEmail.mockResolvedValue({
        ...mockUser,
        isActive: false,
      });
      bcrypt.compare.mockResolvedValue(true);

      await expect(
        service.login(mockUser.email, 'password', makeRes()),
      ).rejects.toThrow(new UnauthorizedException('Account is deactivated'));
      expect(refreshTokenService.createToken).not.toHaveBeenCalled();
    });

    // hardening-plan #26: repeated bad passwords lock the account instead of
    // being retryable forever.
    it('records a failed attempt on a wrong password', async () => {
      userService.findByEmail.mockResolvedValue(mockUser);
      bcrypt.compare.mockResolvedValue(false);

      await expect(
        service.login(mockUser.email, 'wrong', makeRes()),
      ).rejects.toThrow(UnauthorizedException);
      expect(userService.recordFailedLogin).toHaveBeenCalledWith(mockUser.id);
    });

    it('does not record a failed attempt for an unknown email (nothing to track)', async () => {
      userService.findByEmail.mockResolvedValue(null);
      bcrypt.compare.mockResolvedValue(false);

      await expect(service.login('no@user', 'pass', makeRes())).rejects.toThrow(
        UnauthorizedException,
      );
      expect(userService.recordFailedLogin).not.toHaveBeenCalled();
    });

    it('never compares a locked account against its real hash', async () => {
      const locked = {
        ...mockUser,
        lockedUntil: new Date(Date.now() + 60_000),
      };
      userService.findByEmail.mockResolvedValue(locked);
      bcrypt.hash.mockResolvedValue('dummy-hash');
      bcrypt.compare.mockResolvedValue(false);

      await expect(
        service.login(mockUser.email, 'password', makeRes()),
      ).rejects.toThrow(UnauthorizedException);

      // The lockout is only a lockout if the real hash is never consulted —
      // otherwise a locked account is still a working password oracle. The
      // dummy compare that *does* run is the timing equaliser, below.
      expect(bcrypt.compare).not.toHaveBeenCalledWith(
        'password',
        locked.password,
      );
      expect(userService.recordFailedLogin).not.toHaveBeenCalled();
      expect(refreshTokenService.createToken).not.toHaveBeenCalled();
    });

    it('allows login once the lock has expired', async () => {
      userService.findByEmail.mockResolvedValue({
        ...mockUser,
        lockedUntil: new Date(Date.now() - 60_000),
      });
      bcrypt.compare.mockResolvedValue(true);
      userService.getUserRoles.mockResolvedValue([]);
      jwtService.signAsync.mockResolvedValue('access-token');
      refreshTokenService.createToken.mockResolvedValue({
        cookieValue: '1.random',
        expiresAt: new Date(),
      });

      await service.login(mockUser.email, 'password', makeRes());
      expect(userService.resetFailedLogins).toHaveBeenCalledWith(mockUser.id);
    });

    it('resets the failed-attempt counter on a successful login', async () => {
      userService.findByEmail.mockResolvedValue(mockUser);
      bcrypt.compare.mockResolvedValue(true);
      userService.getUserRoles.mockResolvedValue([]);
      jwtService.signAsync.mockResolvedValue('access-token');
      refreshTokenService.createToken.mockResolvedValue({
        cookieValue: '1.random',
        expiresAt: new Date(),
      });

      await service.login(mockUser.email, 'password', makeRes());
      expect(userService.resetFailedLogins).toHaveBeenCalledWith(mockUser.id);
    });
  });

  // Tier 2, first bullet: the failure modes a stranger can reach must be
  // indistinguishable from one another. Asserting each one's message in its
  // own test (above) proves each is *right*; only comparing them to each
  // other proves they are the *same*, which is the actual property (#19/#20).
  describe('login failure parity', () => {
    /** Runs a login expected to fail and returns its status + body. */
    const failureOf = async (
      email: string,
      password: string,
    ): Promise<{ status: number; body: unknown }> => {
      try {
        await service.login(email, password, makeRes());
      } catch (error) {
        const http = error as HttpException;
        return { status: http.getStatus(), body: http.getResponse() };
      }
      throw new Error('expected login to fail');
    };

    beforeEach(() => {
      bcrypt.hash.mockResolvedValue('dummy-hash');
    });

    it('returns an identical status and body for unknown email, wrong password and a locked account', async () => {
      userService.findByEmail.mockResolvedValue(null);
      bcrypt.compare.mockResolvedValue(false);
      const unknownEmail = await failureOf('nobody@example.com', 'pw');

      userService.findByEmail.mockResolvedValue(mockUser);
      bcrypt.compare.mockResolvedValue(false);
      const wrongPassword = await failureOf(mockUser.email, 'wrong');

      userService.findByEmail.mockResolvedValue({
        ...mockUser,
        lockedUntil: new Date(Date.now() + 60_000),
      });
      bcrypt.compare.mockResolvedValue(false);
      const lockedAccount = await failureOf(mockUser.email, 'pw');

      expect(wrongPassword).toEqual(unknownEmail);
      // A distinct "account temporarily locked" body was an enumeration
      // oracle needing no password: five junk attempts, then read the sixth
      // response to learn whether the address is registered.
      expect(lockedAccount).toEqual(unknownEmail);
      expect(unknownEmail.status).toBe(401);
    });

    it('runs one bcrypt compare on every one of those paths, so latency does not separate them', async () => {
      const compareCounts: number[] = [];

      for (const setup of [
        () => userService.findByEmail.mockResolvedValue(null),
        () => userService.findByEmail.mockResolvedValue(mockUser),
        () =>
          userService.findByEmail.mockResolvedValue({
            ...mockUser,
            lockedUntil: new Date(Date.now() + 60_000),
          }),
      ]) {
        bcrypt.compare.mockClear();
        bcrypt.compare.mockResolvedValue(false);
        setup();
        await failureOf(mockUser.email, 'pw');
        compareCounts.push(bcrypt.compare.mock.calls.length);
      }

      expect(compareCounts).toEqual([1, 1, 1]);
    });

    it('fails a deactivated account with the same 401, and only after the password matched', async () => {
      userService.findByEmail.mockResolvedValue({
        ...mockUser,
        isActive: false,
      });

      // Wrong password on a deactivated account: the generic failure, so the
      // account's existence *and* its state stay hidden from a stranger.
      bcrypt.compare.mockResolvedValue(false);
      const withoutPassword = await failureOf(mockUser.email, 'wrong');
      expect(withoutPassword.body).toEqual(
        expect.objectContaining({ message: 'Invalid credentials' }),
      );

      // With the correct password the message is specific — deliberately.
      // Reaching it already requires the credential, so it reveals nothing an
      // attacker did not have to know first, and the alternative sends a real
      // user round the password-reset loop for a problem resetting cannot fix.
      bcrypt.compare.mockResolvedValue(true);
      const withPassword = await failureOf(mockUser.email, 'password');
      expect(withPassword.status).toBe(withoutPassword.status);
      expect(withPassword.body).toEqual(
        expect.objectContaining({ message: 'Account is deactivated' }),
      );
    });
  });

  // #27: the cookie flags are the session's only transport protection, and
  // the domain was hardcoded to a domain this API is not served from.
  describe('cookie flags per environment', () => {
    const successfulLogin = async (svc: AuthService) => {
      userService.findByEmail.mockResolvedValue(mockUser);
      bcrypt.compare.mockResolvedValue(true);
      userService.getUserRoles.mockResolvedValue([]);
      jwtService.signAsync.mockResolvedValue('access-token');
      refreshTokenService.createToken.mockResolvedValue({
        cookieValue: '1.random',
        expiresAt: new Date(Date.now() + 60_000),
      });
      const res = makeRes();
      await svc.login(mockUser.email, 'password', res);
      return Object.fromEntries(
        res.cookie.mock.calls.map((call: any[]) => [call[0], call[2]]),
      ) as Record<string, any>;
    };

    it('sets secure, httpOnly, sameSite=lax and the configured domain in production', async () => {
      const svc = await buildService({
        NODE_ENV: 'production',
        COOKIE_DOMAIN: '.printobd.com',
      });
      const cookies = await successfulLogin(svc);

      for (const name of ['refresh_token', 'accessToken']) {
        expect(cookies[name]).toEqual(
          expect.objectContaining({
            httpOnly: true,
            secure: true,
            sameSite: 'lax',
            domain: '.printobd.com',
            path: '/',
          }),
        );
      }
    });

    it('omits domain entirely when COOKIE_DOMAIN is unset, rather than defaulting to one', async () => {
      const svc = await buildService({ NODE_ENV: 'production' });
      const cookies = await successfulLogin(svc);

      // A wrong `domain` is worse than none: the browser drops the cookie and
      // the session silently never establishes.
      expect(cookies.accessToken).not.toHaveProperty('domain');
      expect(cookies.accessToken.secure).toBe(true);
    });

    it('ignores a whitespace-only COOKIE_DOMAIN', async () => {
      const svc = await buildService({
        NODE_ENV: 'production',
        COOKIE_DOMAIN: '   ',
      });
      const cookies = await successfulLogin(svc);
      expect(cookies.accessToken).not.toHaveProperty('domain');
    });

    it('drops secure outside production so the dev cookie survives plain http', async () => {
      const svc = await buildService({ NODE_ENV: 'development' });
      const cookies = await successfulLogin(svc);

      expect(cookies.accessToken).toEqual(
        expect.objectContaining({
          httpOnly: true,
          secure: false,
          sameSite: 'lax',
        }),
      );
      // httpOnly is not environment-dependent — an XSS in dev reads a dev
      // session, and dev sessions are how staging data leaks.
      expect(cookies.refresh_token.httpOnly).toBe(true);
      expect(cookies.accessToken).not.toHaveProperty('domain');
    });

    it('clears cookies on logout with the same flags it set them with', async () => {
      const svc = await buildService({
        NODE_ENV: 'production',
        COOKIE_DOMAIN: '.printobd.com',
      });
      const res = makeRes();
      await svc.logout({ cookies: { refresh_token: '1.secret' } } as any, res);

      // A clearCookie whose attributes do not match the set is a no-op in
      // every browser — logout would appear to work and leave the session up.
      for (const call of res.clearCookie.mock.calls) {
        expect(call[1]).toEqual(
          expect.objectContaining({
            httpOnly: true,
            secure: true,
            sameSite: 'lax',
            domain: '.printobd.com',
            path: '/',
          }),
        );
      }
      // refresh_token, accessToken, sid.
      expect(res.clearCookie).toHaveBeenCalledTimes(3);
    });
  });

  // The bug this suite exists for: the dashboard died after 15 minutes and
  // refresh could not recover it, because the CSRF token was bound to the
  // access-token cookie — a value that expires on its own and is replaced on
  // every refresh. `sid` is the stable name for the session that replaced it
  // (common/session-id.ts), and these pin the three moments it may change.
  describe('the CSRF session identifier (sid)', () => {
    const cookiesFrom = (res: any): Record<string, any> =>
      Object.fromEntries(
        res.cookie.mock.calls.map((call: any[]) => [call[0], call[1]]),
      );

    it('mints a fresh one at login, alongside the session cookies', async () => {
      userService.findByEmail.mockResolvedValue(mockUser);
      bcrypt.compare.mockResolvedValue(true);
      userService.getUserRoles.mockResolvedValue([]);
      jwtService.signAsync.mockResolvedValue('access-token');
      refreshTokenService.createToken.mockResolvedValue({
        cookieValue: '1.random',
        expiresAt: new Date(Date.now() + 60_000),
      });

      const res = makeRes();
      await service.login(mockUser.email, 'password', res);

      // 43 base64url chars = the 256 bits generateSessionId promises. A short
      // or guessable identifier would let an attacker mint a CSRF token bound
      // to a session they do not have.
      expect(cookiesFrom(res)[SESSION_ID_COOKIE]).toMatch(
        /^[A-Za-z0-9_-]{43}$/,
      );
    });

    it('outlives the access token: two logins never share one', async () => {
      userService.findByEmail.mockResolvedValue(mockUser);
      bcrypt.compare.mockResolvedValue(true);
      userService.getUserRoles.mockResolvedValue([]);
      jwtService.signAsync.mockResolvedValue('access-token');
      refreshTokenService.createToken.mockResolvedValue({
        cookieValue: '1.random',
        expiresAt: new Date(Date.now() + 60_000),
      });

      const first = makeRes();
      await service.login(mockUser.email, 'password', first);
      const second = makeRes();
      await service.login(mockUser.email, 'password', second);

      // Signing in must retire the identifier the caller arrived with, or a
      // CSRF token minted under an attacker-fixed identity survives into the
      // victim's authenticated session.
      expect(cookiesFrom(first)[SESSION_ID_COOKIE]).not.toBe(
        cookiesFrom(second)[SESSION_ID_COOKIE],
      );
    });

    it('leaves an existing one untouched on refresh — the whole point', async () => {
      armRotation('2.rotated', new Date(Date.now() + 60_000), mockUser.id);
      userService.findOne.mockResolvedValue(mockUser);
      userService.getUserRoles.mockResolvedValue(['STAFF']);
      jwtService.signAsync.mockResolvedValue('new-access');

      const res = makeRes();
      await service.refreshAccessToken(
        {
          cookies: { refresh_token: '1.old', [SESSION_ID_COOKIE]: 'existing' },
        } as any,
        res,
      );

      // Rotating it here would invalidate the caller's CSRF token on every
      // refresh, which 403s their next mutating request — the second half of
      // the original bug.
      expect(cookiesFrom(res)).not.toHaveProperty(SESSION_ID_COOKIE);
    });

    it('backfills one on refresh for a session that predates the cookie', async () => {
      armRotation('2.rotated', new Date(Date.now() + 60_000), mockUser.id);
      userService.findOne.mockResolvedValue(mockUser);
      userService.getUserRoles.mockResolvedValue(['STAFF']);
      jwtService.signAsync.mockResolvedValue('new-access');

      const res = makeRes();
      await service.refreshAccessToken(
        { cookies: { refresh_token: '1.old' } } as any,
        res,
      );

      // Sessions live for 30 days, so without this a session established
      // before the deploy runs on the empty-string identifier for a month.
      expect(cookiesFrom(res)[SESSION_ID_COOKIE]).toMatch(
        /^[A-Za-z0-9_-]{43}$/,
      );
    });

    it('is cleared at logout', async () => {
      const res = makeRes();
      await service.logout(
        { cookies: { refresh_token: '1.secret' } } as any,
        res,
      );

      expect(res.clearCookie).toHaveBeenCalledWith(
        SESSION_ID_COOKIE,
        expect.objectContaining({ httpOnly: true, path: '/' }),
      );
    });
  });

  describe('access-token cookie lifetime', () => {
    it('expires exactly when the token it carries does', async () => {
      userService.findByEmail.mockResolvedValue(mockUser);
      bcrypt.compare.mockResolvedValue(true);
      userService.getUserRoles.mockResolvedValue([]);
      jwtService.signAsync.mockResolvedValue('access-token');
      refreshTokenService.createToken.mockResolvedValue({
        cookieValue: '1.random',
        expiresAt: new Date(Date.now() + 60_000),
      });

      const res = makeRes();
      await service.login(mockUser.email, 'password', res);

      const call = res.cookie.mock.calls.find(
        (c: any[]) => c[0] === 'accessToken',
      );
      // Not `Date.now() + 15min`: that was a second, independent number that
      // ignored JWT_EXPIRATION_TIME entirely.
      expect(call[2].expires).toEqual(
        new Date(ACCESS_TOKEN_EXP_SECONDS * 1000),
      );
    });

    it('falls back to a session cookie when the token carries no exp', async () => {
      jwtService.decode.mockReturnValueOnce(null as any);
      userService.findByEmail.mockResolvedValue(mockUser);
      bcrypt.compare.mockResolvedValue(true);
      userService.getUserRoles.mockResolvedValue([]);
      jwtService.signAsync.mockResolvedValue('access-token');
      refreshTokenService.createToken.mockResolvedValue({
        cookieValue: '1.random',
        expiresAt: new Date(Date.now() + 60_000),
      });

      const res = makeRes();
      await service.login(mockUser.email, 'password', res);

      const call = res.cookie.mock.calls.find(
        (c: any[]) => c[0] === 'accessToken',
      );
      // Undefined is the safe direction — the guard still rejects the token on
      // its own merits; a bogus date could kill a live session.
      expect(call[2].expires).toBeUndefined();
    });
  });

  describe('refreshAccessToken', () => {
    it('rotates the refresh token and re-signs current roles', async () => {
      const expiresAt = new Date(Date.now() + 60_000);
      armRotation('2.rotated', expiresAt, mockUser.id);
      userService.findOne.mockResolvedValue(mockUser);
      userService.getUserRoles.mockResolvedValue(['STAFF']);
      jwtService.signAsync.mockResolvedValue('new-access');

      const res = makeRes();
      const out = await service.refreshAccessToken(
        { cookies: { refresh_token: '1.old' } } as any,
        res,
      );

      expect(refreshTokenService.validate).toHaveBeenCalledWith('1.old');
      expect(jwtService.signAsync).toHaveBeenCalledWith({
        id: mockUser.id,
        roles: ['STAFF'],
      });
      expect(res.cookie).toHaveBeenCalledWith(
        'refresh_token',
        '2.rotated',
        expect.objectContaining({ expires: expiresAt }),
      );
      expect(res.cookie).toHaveBeenCalledWith(
        'accessToken',
        'new-access',
        expect.any(Object),
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(out).toBe(res);
    });

    it('rejects when no refresh token cookie is present', async () => {
      await expect(
        service.refreshAccessToken({ cookies: {} } as any, makeRes()),
      ).rejects.toThrow(UnauthorizedException);
    });

    // The hourly-logout bug, at the layer where it was fixed. Everything that
    // can fail must run BEFORE the presented token is retired, so a blip costs
    // the caller one 401 and not their session. Rotation happening here at all
    // used to mean the row was already deleted by the time these threw.
    it.each([
      ['the user lookup fails', () => userService.findOne],
      ['the role lookup fails', () => userService.getUserRoles],
    ])('does not retire the refresh token when %s', async (_label, pick) => {
      refreshTokenService.validate.mockResolvedValue({
        tokenId: 1,
        userId: mockUser.id,
      });
      userService.findOne.mockResolvedValue(mockUser);
      userService.getUserRoles.mockResolvedValue(['STAFF']);
      pick().mockRejectedValue(new Error('Connection terminated unexpectedly'));

      await expect(
        service.refreshAccessToken(
          { cookies: { refresh_token: '1.old' } } as any,
          makeRes(),
        ),
      ).rejects.toThrow(new UnauthorizedException('Invalid refresh token'));

      // The cookie the browser still holds must still work on the retry.
      expect(refreshTokenService.rotate).not.toHaveBeenCalled();
    });

    it('does not retire the refresh token when signing the access token fails', async () => {
      refreshTokenService.validate.mockResolvedValue({
        tokenId: 1,
        userId: mockUser.id,
      });
      userService.findOne.mockResolvedValue(mockUser);
      userService.getUserRoles.mockResolvedValue(['STAFF']);
      jwtService.signAsync.mockRejectedValue(new Error('secretOrPrivateKey'));

      await expect(
        service.refreshAccessToken(
          { cookies: { refresh_token: '1.old' } } as any,
          makeRes(),
        ),
      ).rejects.toThrow(new UnauthorizedException('Invalid refresh token'));

      expect(refreshTokenService.rotate).not.toHaveBeenCalled();
    });

    it('retires the token only after the replacement exists', async () => {
      const order: string[] = [];
      refreshTokenService.validate.mockImplementation(async () => {
        order.push('validate');
        return { tokenId: 1, userId: mockUser.id };
      });
      userService.findOne.mockImplementation(async () => {
        order.push('findOne');
        return mockUser;
      });
      userService.getUserRoles.mockImplementation(async () => {
        order.push('getUserRoles');
        return ['STAFF'];
      });
      jwtService.signAsync.mockImplementation(async () => {
        order.push('sign');
        return 'new-access';
      });
      refreshTokenService.rotate.mockImplementation(async () => {
        order.push('rotate');
        return {
          cookieValue: '2.rotated',
          expiresAt: new Date(Date.now() + 60_000),
          userId: mockUser.id,
        };
      });

      await service.refreshAccessToken(
        { cookies: { refresh_token: '1.old' } } as any,
        makeRes(),
      );

      expect(order).toEqual([
        'validate',
        'findOne',
        'getUserRoles',
        'sign',
        'rotate',
      ]);
    });

    it('rejects when the stored refresh token is invalid', async () => {
      refreshTokenService.validate.mockRejectedValue(
        new Error('reuse detected'),
      );

      await expect(
        service.refreshAccessToken(
          { cookies: { refresh_token: '1.bad' } } as any,
          makeRes(),
        ),
      ).rejects.toThrow(UnauthorizedException);
    });

    // hardening-plan #20: the account may have been deactivated after this
    // refresh token was issued — the rotated token must not survive.
    it('rejects and burns every session when the account was deactivated mid-session', async () => {
      const expiresAt = new Date(Date.now() + 60_000);
      armRotation('2.rotated', expiresAt, mockUser.id);
      userService.findOne.mockResolvedValue({ ...mockUser, isActive: false });

      await expect(
        service.refreshAccessToken(
          { cookies: { refresh_token: '1.old' } } as any,
          makeRes(),
        ),
      ).rejects.toThrow(UnauthorizedException);

      expect(refreshTokenService.revokeAllForUser).toHaveBeenCalledWith(
        mockUser.id,
      );
      expect(jwtService.signAsync).not.toHaveBeenCalled();
    });

    it.each([
      ['expired', 'Token expired'],
      ['revoked', 'Token invalid'],
      ['reused', 'Possible token reuse detected'],
    ])(
      'answers a %s refresh token with a 401 and mints nothing',
      async (_label, message) => {
        refreshTokenService.validate.mockRejectedValue(
          new UnauthorizedException(message),
        );

        await expect(
          service.refreshAccessToken(
            { cookies: { refresh_token: '1.whatever' } } as any,
            makeRes(),
          ),
        ).rejects.toThrow(new UnauthorizedException(message));

        expect(jwtService.signAsync).not.toHaveBeenCalled();
      },
    );

    // The catch used to be `throw new UnauthorizedException(err.message)`,
    // which handed the caller whatever the layer below said — a Prisma error
    // with column or connection detail in it is the #28 leak wearing a 401.
    it('does not echo an unexpected failure message to the caller', async () => {
      refreshTokenService.validate.mockRejectedValue(
        new Error(
          'Invalid `prisma.refreshToken.findUnique()` invocation: postgres://user:pw@host',
        ),
      );

      await expect(
        service.refreshAccessToken(
          { cookies: { refresh_token: '1.old' } } as any,
          makeRes(),
        ),
      ).rejects.toThrow(new UnauthorizedException('Invalid refresh token'));
    });

    it('re-signs whatever roles the user holds now, not the ones in the old token', async () => {
      armRotation('2.rotated', new Date(Date.now() + 60_000), mockUser.id);
      userService.findOne.mockResolvedValue(mockUser);
      userService.getUserRoles.mockResolvedValue(['STAFF']);
      jwtService.signAsync.mockResolvedValue('new-access');

      await service.refreshAccessToken(
        { cookies: { refresh_token: '1.old' } } as any,
        makeRes(),
      );

      // A role reassignment takes full effect at the latest by the next
      // refresh — re-signing the old payload would extend the stale roles
      // another 30 days. (Permission-level revocation now also propagates
      // within the cache's ~60s TTL, independent of refresh — see
      // PermissionsCacheService.)
      expect(userService.getUserRoles).toHaveBeenCalledWith(mockUser.id);
      expect(jwtService.signAsync).toHaveBeenCalledWith({
        id: mockUser.id,
        roles: ['STAFF'],
      });
    });
  });

  describe('logout', () => {
    it('hands the whole cookie value to the service and clears both cookies', async () => {
      const res = makeRes();
      await service.logout(
        { cookies: { refresh_token: '42.secret' } } as any,
        res,
      );

      // The secret half must travel with the id — passing '42' alone is what
      // let anyone revoke another user's session (hardening-plan #11).
      expect(refreshTokenService.revokeByCookieValue).toHaveBeenCalledWith(
        '42.secret',
      );
      expect(res.clearCookie).toHaveBeenCalledWith(
        'refresh_token',
        expect.any(Object),
      );
      expect(res.clearCookie).toHaveBeenCalledWith(
        'accessToken',
        expect.any(Object),
      );
      expect(res.json).toHaveBeenCalledWith({
        message: 'Logged out successfully',
      });
    });

    it('still clears the access token when no refresh cookie is present', async () => {
      const res = makeRes();
      await service.logout({ cookies: {} } as any, res);

      expect(refreshTokenService.revokeByCookieValue).not.toHaveBeenCalled();
      expect(res.clearCookie).toHaveBeenCalledWith(
        'accessToken',
        expect.any(Object),
      );
    });

    // A revoke-by-id helper is the vulnerability itself; assert it is gone so
    // it cannot come back as a convenience method.
    it('exposes no way to revoke a session by id alone', () => {
      expect(
        Object.getOwnPropertyNames(RefreshTokenService.prototype),
      ).not.toContain('revoke');
    });
  });

  describe('getCurrentUser', () => {
    it('returns public fields plus roles and permissions and never the password', async () => {
      userService.findOneWithRolesAndPermissions.mockResolvedValue({
        ...mockUser,
        roles: ['STAFF'],
        permissions: ['user:read'],
      });

      const result = await service.getCurrentUser(mockUser.id);

      expect(result).toEqual({
        id: mockUser.id,
        email: mockUser.email,
        fullName: mockUser.fullName,
        isActive: mockUser.isActive,
        roles: ['STAFF'],
        permissions: ['user:read'],
      });
      expect(result).not.toHaveProperty('password');
    });

    // One query, not three. The old shape walked the same user→roles→role
    // subtree three times to build one response.
    it('resolves the whole response in a single query', async () => {
      userService.findOneWithRolesAndPermissions.mockResolvedValue({
        ...mockUser,
        roles: ['STAFF'],
        permissions: ['user:read'],
      });

      await service.getCurrentUser(mockUser.id);

      expect(userService.findOneWithRolesAndPermissions).toHaveBeenCalledTimes(
        1,
      );
      expect(userService.getUserRoles).not.toHaveBeenCalled();
      expect(userService.getUserPermissions).not.toHaveBeenCalled();
    });

    it('throws when the user no longer exists', async () => {
      userService.findOneWithRolesAndPermissions.mockResolvedValue(null);

      await expect(service.getCurrentUser(999)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('changePassword', () => {
    const dto = { prevPassword: 'old', newPassword: 'new' } as any;

    it('hashes and stores the new password when the old one matches', async () => {
      userService.findOneWithPassword.mockResolvedValue(mockUser);
      bcrypt.compare.mockResolvedValue(true);
      bcrypt.hash.mockResolvedValue('new-hash');

      const result = await service.changePassword(mockUser.id, dto);

      expect(bcrypt.compare).toHaveBeenCalledWith('old', mockUser.password);
      expect(userService.setPasswordHash).toHaveBeenCalledWith(
        mockUser.id,
        'new-hash',
      );
      // hardening-plan #22: a stolen session must not survive its own
      // owner changing the password.
      expect(refreshTokenService.revokeAllForUser).toHaveBeenCalledWith(
        mockUser.id,
      );
      expect(result).toEqual({ message: 'Password changed successfully' });
    });

    it('rejects an incorrect old password without writing anything', async () => {
      userService.findOneWithPassword.mockResolvedValue(mockUser);
      bcrypt.compare.mockResolvedValue(false);

      await expect(service.changePassword(mockUser.id, dto)).rejects.toThrow(
        BadRequestException,
      );
      expect(userService.update).not.toHaveBeenCalled();
      expect(refreshTokenService.revokeAllForUser).not.toHaveBeenCalled();
    });

    it('throws when the user does not exist', async () => {
      userService.findOneWithPassword.mockRejectedValue(
        new NotFoundException('User with ID 999 not found'),
      );

      await expect(service.changePassword(999, dto)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('forgotPassword', () => {
    // #44: mail delivery is disconnected, so minting a token nobody can
    // redeem and telling the caller "a reset link has been sent" is a dead
    // end dressed up as success. It now fails loudly instead.
    it('rejects with 503 rather than advertising a reset email that is never sent', async () => {
      await expect(service.forgotPassword(mockUser.email)).rejects.toThrow(
        ServiceUnavailableException,
      );

      expect(userService.findByEmail).not.toHaveBeenCalled();
      expect(prisma.passwordResetToken.create).not.toHaveBeenCalled();
      expect(mailService.sendPasswordResetEmail).not.toHaveBeenCalled();
    });

    it('fails before any lookup, so it cannot be used to enumerate accounts', async () => {
      await expect(
        service.forgotPassword('stranger@example.com'),
      ).rejects.toThrow(ServiceUnavailableException);

      expect(userService.findByEmail).not.toHaveBeenCalled();
      expect(prisma.passwordResetToken.create).not.toHaveBeenCalled();
    });
  });

  describe('resetPassword', () => {
    it('updates the password and burns every outstanding token', async () => {
      prisma.passwordResetToken.findFirst.mockResolvedValue({
        userId: mockUser.id,
      });
      bcrypt.hash.mockResolvedValue('reset-hash');

      const result = await service.resetPassword('raw-token', 'new');

      // Lookup must be by hash, and must exclude expired rows.
      const where = prisma.passwordResetToken.findFirst.mock.calls[0][0].where;
      expect(where.tokenHash).toMatch(/^[a-f0-9]{64}$/);
      expect(where.expiresAt.gt).toBeInstanceOf(Date);

      expect(userService.setPasswordHash).toHaveBeenCalledWith(
        mockUser.id,
        'reset-hash',
      );
      expect(prisma.passwordResetToken.deleteMany).toHaveBeenCalledWith({
        where: { userId: mockUser.id },
      });
      // hardening-plan #22
      expect(refreshTokenService.revokeAllForUser).toHaveBeenCalledWith(
        mockUser.id,
      );
      expect(result).toEqual({
        message: 'Password has been successfully reset',
      });
    });

    it('rejects an invalid or expired token without touching the password', async () => {
      prisma.passwordResetToken.findFirst.mockResolvedValue(null);

      await expect(service.resetPassword('bad', 'new')).rejects.toThrow(
        BadRequestException,
      );
      expect(userService.update).not.toHaveBeenCalled();
      expect(refreshTokenService.revokeAllForUser).not.toHaveBeenCalled();
    });

    // The row stores a sha256 of the token, so a caller holding the *hash*
    // (a database read, a backup) must not be able to redeem it as the token.
    it('looks the token up by its hash, so the stored value is not itself redeemable', async () => {
      prisma.passwordResetToken.findFirst.mockResolvedValue(null);
      const raw = 'raw-token';
      const hash = crypto.createHash('sha256').update(raw).digest('hex');

      await expect(service.resetPassword(raw, 'new')).rejects.toThrow(
        BadRequestException,
      );
      expect(
        prisma.passwordResetToken.findFirst.mock.calls[0][0].where.tokenHash,
      ).toBe(hash);

      // Presenting the stored hash hashes it again and matches nothing.
      prisma.passwordResetToken.findFirst.mockClear();
      await expect(service.resetPassword(hash, 'new')).rejects.toThrow(
        BadRequestException,
      );
      expect(
        prisma.passwordResetToken.findFirst.mock.calls[0][0].where.tokenHash,
      ).not.toBe(hash);
    });

    // Single-use: the row is deleted on redemption, so the same link cannot
    // be replayed — a reset link lives in an inbox, and inboxes get read.
    it('deletes every reset row for the user, so the link is single-use', async () => {
      prisma.passwordResetToken.findFirst.mockResolvedValue({
        userId: mockUser.id,
      });
      bcrypt.hash.mockResolvedValue('reset-hash');

      await service.resetPassword('raw-token', 'new');

      expect(prisma.passwordResetToken.deleteMany).toHaveBeenCalledWith({
        where: { userId: mockUser.id },
      });

      // Replaying it now finds nothing.
      prisma.passwordResetToken.findFirst.mockResolvedValue(null);
      await expect(service.resetPassword('raw-token', 'other')).rejects.toThrow(
        BadRequestException,
      );
      expect(userService.setPasswordHash).toHaveBeenCalledTimes(1);
    });

    // The 15-minute window is enforced by the `expiresAt: { gt: now }` filter,
    // so the boundary is only real if `now` is the request's clock. Fake
    // timers plus a findFirst that actually evaluates the clause is what
    // distinguishes a correct filter from one that is merely present.
    describe('expiry boundary', () => {
      const issuedAt = new Date('2026-07-28T12:00:00.000Z');
      const expiresAt = new Date(issuedAt.getTime() + 15 * 60 * 1000);

      beforeEach(() => {
        jest.useFakeTimers();
        prisma.passwordResetToken.findFirst.mockImplementation(
          async ({ where }: any) =>
            where.expiresAt.gt < expiresAt
              ? { userId: mockUser.id, expiresAt }
              : null,
        );
        bcrypt.hash.mockResolvedValue('reset-hash');
      });

      afterEach(() => {
        jest.useRealTimers();
      });

      it('accepts a token one millisecond before it expires', async () => {
        jest.setSystemTime(new Date(expiresAt.getTime() - 1));

        await expect(
          service.resetPassword('raw-token', 'new'),
        ).resolves.toEqual({ message: 'Password has been successfully reset' });
      });

      it('rejects a token at exactly its expiry instant', async () => {
        jest.setSystemTime(expiresAt);

        await expect(service.resetPassword('raw-token', 'new')).rejects.toThrow(
          BadRequestException,
        );
        expect(userService.setPasswordHash).not.toHaveBeenCalled();
      });

      it('rejects a token 15 minutes and one second after it was issued', async () => {
        jest.setSystemTime(
          new Date(issuedAt.getTime() + 15 * 60 * 1000 + 1000),
        );

        await expect(service.resetPassword('raw-token', 'new')).rejects.toThrow(
          BadRequestException,
        );
        expect(refreshTokenService.revokeAllForUser).not.toHaveBeenCalled();
      });
    });
  });

  describe('googleLogin', () => {
    const googlePayload = {
      sub: 'google-sub-1',
      email: 'googler@example.com',
      email_verified: true,
      name: 'Googler',
      picture: 'https://example.com/pic.png',
    };

    it('rejects when GOOGLE_CLIENT_ID is not configured', async () => {
      const svc = await buildService({});

      await expect(svc.googleLogin('id-token', makeRes())).rejects.toThrow(
        ServiceUnavailableException,
      );
      expect(userService.findOrCreateByGoogle).not.toHaveBeenCalled();
    });

    it('rejects an idToken that fails verification, without leaking the library message', async () => {
      const svc = await buildService({ GOOGLE_CLIENT_ID: 'client-id' });
      lastGoogleClient().verifyIdToken.mockRejectedValue(
        new Error('Wrong recipient, payload audience != client-id'),
      );

      await expect(svc.googleLogin('bad-token', makeRes())).rejects.toThrow(
        new UnauthorizedException('Invalid Google token'),
      );
    });

    it.each([
      ['no email', { ...googlePayload, email: undefined }],
      ['an unverified email', { ...googlePayload, email_verified: false }],
      ['no sub', { ...googlePayload, sub: undefined }],
    ])('rejects a payload with %s', async (_label, payload) => {
      const svc = await buildService({ GOOGLE_CLIENT_ID: 'client-id' });
      lastGoogleClient().verifyIdToken.mockResolvedValue({
        getPayload: () => payload,
      });

      await expect(svc.googleLogin('id-token', makeRes())).rejects.toThrow(
        new UnauthorizedException('Google account has no verified email'),
      );
      expect(userService.findOrCreateByGoogle).not.toHaveBeenCalled();
    });

    it('rejects a deactivated google-linked account', async () => {
      const svc = await buildService({ GOOGLE_CLIENT_ID: 'client-id' });
      lastGoogleClient().verifyIdToken.mockResolvedValue({
        getPayload: () => googlePayload,
      });
      bcrypt.hash.mockResolvedValue('random-hash');
      userService.findOrCreateByGoogle.mockResolvedValue({
        user: { ...mockUser, isActive: false },
        isNewUser: false,
      });

      await expect(svc.googleLogin('id-token', makeRes())).rejects.toThrow(
        new UnauthorizedException('Account is deactivated'),
      );
      expect(refreshTokenService.createToken).not.toHaveBeenCalled();
    });

    it('creates/links the account by google sub and issues a session', async () => {
      const svc = await buildService({ GOOGLE_CLIENT_ID: 'client-id' });
      lastGoogleClient().verifyIdToken.mockResolvedValue({
        getPayload: () => googlePayload,
      });
      bcrypt.hash.mockResolvedValue('random-hash');
      userService.findOrCreateByGoogle.mockResolvedValue({
        user: mockUser,
        isNewUser: true,
      });
      userService.getUserRoles.mockResolvedValue(['STAFF']);
      jwtService.signAsync.mockResolvedValue('access-token');
      const expiresAt = new Date(Date.now() + 60_000);
      refreshTokenService.createToken.mockResolvedValue({
        cookieValue: '1.random',
        expiresAt,
      });

      const res = makeRes();
      await svc.googleLogin('id-token', res);

      expect(lastGoogleClient().verifyIdToken).toHaveBeenCalledWith({
        idToken: 'id-token',
        audience: 'client-id',
      });
      expect(userService.findOrCreateByGoogle).toHaveBeenCalledWith(
        {
          googleId: googlePayload.sub,
          email: googlePayload.email,
          fullName: googlePayload.name,
          avatarUrl: googlePayload.picture,
        },
        'random-hash',
      );
      expect(res.json).toHaveBeenCalledWith({
        user: { name: mockUser.fullName, email: mockUser.email },
        isNewUser: true,
      });
    });

    it("falls back to 'New User' when Google reports no display name", async () => {
      const svc = await buildService({ GOOGLE_CLIENT_ID: 'client-id' });
      lastGoogleClient().verifyIdToken.mockResolvedValue({
        getPayload: () => ({ ...googlePayload, name: undefined }),
      });
      bcrypt.hash.mockResolvedValue('random-hash');
      userService.findOrCreateByGoogle.mockResolvedValue({
        user: mockUser,
        isNewUser: false,
      });
      userService.getUserRoles.mockResolvedValue([]);
      jwtService.signAsync.mockResolvedValue('access-token');
      refreshTokenService.createToken.mockResolvedValue({
        cookieValue: '1.random',
        expiresAt: new Date(),
      });

      await svc.googleLogin('id-token', makeRes());

      expect(userService.findOrCreateByGoogle).toHaveBeenCalledWith(
        expect.objectContaining({ fullName: 'New User' }),
        'random-hash',
      );
    });
  });
});

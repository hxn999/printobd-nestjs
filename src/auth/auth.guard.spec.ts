import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from './auth.guard';
import { PermissionsCacheService } from '../rbac/permissions-cache.service';

/** Minimal ExecutionContext stub carrying a fake request. */
const contextWith = (request: Record<string, unknown>) =>
  ({
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () => undefined,
    getClass: () => undefined,
  }) as unknown as ExecutionContext;

describe('AuthGuard', () => {
  let jwtService: jest.Mocked<Pick<JwtService, 'verifyAsync'>>;
  let reflector: jest.Mocked<Pick<Reflector, 'getAllAndOverride'>>;
  let permissionsCacheService: jest.Mocked<
    Pick<PermissionsCacheService, 'getPermissions'>
  >;
  let guard: AuthGuard;

  beforeEach(() => {
    jwtService = { verifyAsync: jest.fn() };
    reflector = { getAllAndOverride: jest.fn() };
    permissionsCacheService = { getPermissions: jest.fn() };
    guard = new AuthGuard(
      jwtService as unknown as JwtService,
      reflector as unknown as Reflector,
      permissionsCacheService as unknown as PermissionsCacheService,
    );
  });

  it('should be defined', () => {
    expect(guard).toBeDefined();
  });

  it('allows public routes without a token', async () => {
    reflector.getAllAndOverride.mockReturnValue(true);

    await expect(guard.canActivate(contextWith({ cookies: {} }))).resolves.toBe(
      true,
    );
    expect(jwtService.verifyAsync).not.toHaveBeenCalled();
  });

  it('rejects a protected route with no access token cookie', async () => {
    reflector.getAllAndOverride.mockReturnValue(false);

    await expect(
      guard.canActivate(contextWith({ cookies: {} })),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('attaches the decoded payload plus resolved permissions to the request on a valid token', async () => {
    reflector.getAllAndOverride.mockReturnValue(false);
    const payload = { id: 1, roles: ['STAFF'] };
    jwtService.verifyAsync.mockResolvedValue(payload);
    permissionsCacheService.getPermissions.mockResolvedValue(['USER_READ']);
    const request: Record<string, unknown> = {
      cookies: { accessToken: 'good-token' },
    };

    await expect(guard.canActivate(contextWith(request))).resolves.toBe(true);
    expect(jwtService.verifyAsync).toHaveBeenCalledWith('good-token');
    expect(permissionsCacheService.getPermissions).toHaveBeenCalledWith(1);
    expect(request.user).toEqual({ ...payload, permissions: ['USER_READ'] });
  });

  // A Redis outage, or the Postgres fallback in
  // PermissionsCacheService.getPermissions throwing, used to be caught here
  // and answered with `401 Invalid or expired token` — indistinguishable from
  // an expired access token. The client refreshed (which worked), retried, got
  // the same 401, and concluded the session was dead. Infrastructure faults
  // belong in the 5xx range, where they are visible and not a logout.
  it('does not turn a permission-lookup failure into a 401', async () => {
    reflector.getAllAndOverride.mockReturnValue(false);
    jwtService.verifyAsync.mockResolvedValue({ id: 1, roles: ['STAFF'] });
    permissionsCacheService.getPermissions.mockRejectedValue(
      new Error('Connection terminated unexpectedly'),
    );

    await expect(
      guard.canActivate(
        contextWith({ cookies: { accessToken: 'good-token' } }),
      ),
    ).rejects.toThrow('Connection terminated unexpectedly');
  });

  it('rejects an expired or malformed token', async () => {
    reflector.getAllAndOverride.mockReturnValue(false);
    jwtService.verifyAsync.mockRejectedValue(new Error('jwt expired'));

    await expect(
      guard.canActivate(contextWith({ cookies: { accessToken: 'bad' } })),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('reads the token from the cookie only, never from a header a proxy might forward', async () => {
    reflector.getAllAndOverride.mockReturnValue(false);

    await expect(
      guard.canActivate(
        contextWith({
          cookies: {},
          headers: { authorization: 'Bearer forged' },
        }),
      ),
    ).rejects.toThrow(UnauthorizedException);
    expect(jwtService.verifyAsync).not.toHaveBeenCalled();
  });

  it('rejects a request with no cookies object at all', async () => {
    reflector.getAllAndOverride.mockReturnValue(false);

    // `request.cookies` is undefined until cookieParser runs; the guard must
    // not throw a TypeError (a 500) on a request that simply has no session.
    await expect(guard.canActivate(contextWith({}))).rejects.toThrow(
      UnauthorizedException,
    );
  });

  // The cases above stub verifyAsync, which proves the guard's control flow
  // but says nothing about whether the *verification* is real. These run the
  // actual JwtService, so a token that is merely well-formed is not enough.
  describe('against a real JwtService', () => {
    const SECRET = 'a'.repeat(40);
    let realGuard: AuthGuard;
    let real: JwtService;

    const b64 = (value: object) =>
      Buffer.from(JSON.stringify(value))
        .toString('base64')
        .replace(/=/g, '')
        .replace(/\+/g, '-')
        .replace(/\//g, '_');

    beforeEach(() => {
      real = new JwtService({
        secret: SECRET,
        signOptions: { expiresIn: '15m' },
      });
      reflector.getAllAndOverride.mockReturnValue(false);
      permissionsCacheService.getPermissions.mockResolvedValue([]);
      realGuard = new AuthGuard(
        real,
        reflector as unknown as Reflector,
        permissionsCacheService as unknown as PermissionsCacheService,
      );
    });

    it("accepts a token this service signed and attaches its payload plus resolved permissions", async () => {
      const token = await real.signAsync({ id: 7, roles: ['STAFF'] });
      permissionsCacheService.getPermissions.mockResolvedValue(['USER_READ']);
      const request: Record<string, unknown> = {
        cookies: { accessToken: token },
      };

      await expect(realGuard.canActivate(contextWith(request))).resolves.toBe(
        true,
      );
      expect(permissionsCacheService.getPermissions).toHaveBeenCalledWith(7);
      expect(request.user).toEqual(
        expect.objectContaining({ id: 7, roles: ['STAFF'], permissions: ['USER_READ'] }),
      );
    });

    // The classic JWT bypass: strip the signature and claim the token needs
    // none. Anyone could then mint themselves any id and any role set.
    it('rejects an alg:none token carrying an admin payload', async () => {
      const token = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({
        id: 1,
        roles: ['ADMIN'],
      })}.`;

      await expect(
        realGuard.canActivate(contextWith({ cookies: { accessToken: token } })),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('rejects a token whose signature was simply removed', async () => {
      const signed = await real.signAsync({ id: 1, roles: ['ADMIN'] });
      const [header, payload] = signed.split('.');

      await expect(
        realGuard.canActivate(
          contextWith({ cookies: { accessToken: `${header}.${payload}.` } }),
        ),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('rejects a token signed with a different secret', async () => {
      const other = new JwtService({ secret: 'b'.repeat(40) });
      const token = await other.signAsync({ id: 1, roles: ['ADMIN'] });

      await expect(
        realGuard.canActivate(contextWith({ cookies: { accessToken: token } })),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('rejects a token whose payload was edited after signing', async () => {
      const signed = await real.signAsync({ id: 7, roles: [] });
      const [header, , signature] = signed.split('.');
      const tampered = `${header}.${b64({
        id: 7,
        roles: ['ADMIN'],
      })}.${signature}`;

      await expect(
        realGuard.canActivate(
          contextWith({ cookies: { accessToken: tampered } }),
        ),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('rejects an expired token', async () => {
      const token = await real.signAsync(
        { id: 7, roles: [] },
        { expiresIn: '-1s' },
      );

      await expect(
        realGuard.canActivate(contextWith({ cookies: { accessToken: token } })),
      ).rejects.toThrow(UnauthorizedException);
    });

    it.each([
      ['not a jwt at all', 'garbage'],
      ['two segments', 'a.b'],
      ['empty string', ''],
      ['only dots', '..'],
    ])('rejects a %s cookie value', async (_label, token) => {
      await expect(
        realGuard.canActivate(contextWith({ cookies: { accessToken: token } })),
      ).rejects.toThrow(UnauthorizedException);
    });

    // @Public() short-circuits before verification, so a garbage token on a
    // public route must be ignored rather than turned into a 401 — otherwise
    // one stale cookie locks a user out of every public page.
    it('lets a garbage token through on a @Public() route without attaching a user', async () => {
      reflector.getAllAndOverride.mockReturnValue(true);
      const request: Record<string, unknown> = {
        cookies: { accessToken: 'garbage' },
      };

      await expect(realGuard.canActivate(contextWith(request))).resolves.toBe(
        true,
      );
      expect(request.user).toBeUndefined();
    });
  });
});

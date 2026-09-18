import { ExecutionContext } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PublicAuthGuard } from './public-auth.guard';
import { PermissionsCacheService } from '../rbac/permissions-cache.service';

const contextWith = (request: Record<string, unknown>) =>
  ({
    switchToHttp: () => ({ getRequest: () => request }),
  }) as unknown as ExecutionContext;

describe('PublicAuthGuard', () => {
  let jwtService: jest.Mocked<Pick<JwtService, 'verifyAsync'>>;
  let permissionsCacheService: jest.Mocked<
    Pick<PermissionsCacheService, 'getPermissions'>
  >;
  let guard: PublicAuthGuard;

  beforeEach(() => {
    jwtService = { verifyAsync: jest.fn() };
    permissionsCacheService = { getPermissions: jest.fn() };
    guard = new PublicAuthGuard(
      jwtService as unknown as JwtService,
      permissionsCacheService as unknown as PermissionsCacheService,
    );
  });

  it('should be defined', () => {
    expect(guard).toBeDefined();
  });

  it('allows a request through with no access token cookie', async () => {
    await expect(
      guard.canActivate(contextWith({ cookies: {} })),
    ).resolves.toBe(true);
    expect(jwtService.verifyAsync).not.toHaveBeenCalled();
  });

  it('allows a request through when there is no cookies object at all', async () => {
    await expect(guard.canActivate(contextWith({}))).resolves.toBe(true);
    expect(jwtService.verifyAsync).not.toHaveBeenCalled();
  });

  it('attaches the decoded payload plus resolved permissions on a valid token', async () => {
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

  // The counterpart to AuthGuard's rule. A failed permission lookup used to be
  // swallowed here and the request continued as *anonymous*, so a signed-in
  // user's own orders and uploads silently vanished from a 200 response —
  // "it logged me out", with nothing in the logs to say otherwise.
  it('does not silently downgrade a signed-in caller to a guest when the permission lookup fails', async () => {
    jwtService.verifyAsync.mockResolvedValue({ id: 1, roles: ['STAFF'] });
    permissionsCacheService.getPermissions.mockRejectedValue(
      new Error('Connection terminated unexpectedly'),
    );
    const request: Record<string, unknown> = {
      cookies: { accessToken: 'good-token' },
    };

    await expect(guard.canActivate(contextWith(request))).rejects.toThrow(
      'Connection terminated unexpectedly',
    );
    expect(request.user).toBeUndefined();
  });

  // Unlike AuthGuard, an invalid token on a public route must not reject the
  // request — a stale or forged cookie would otherwise lock a visitor out of
  // an endpoint that never required authentication in the first place.
  it('lets the request through without attaching a user when the token is invalid', async () => {
    jwtService.verifyAsync.mockRejectedValue(new Error('jwt malformed'));
    const request: Record<string, unknown> = {
      cookies: { accessToken: 'garbage' },
    };

    await expect(guard.canActivate(contextWith(request))).resolves.toBe(true);
    expect(request.user).toBeUndefined();
  });
});

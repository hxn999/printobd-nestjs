import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RequirePermissionGuard } from './require-permission.guard';
import { PERMISSIONS_KEY } from './decorators/require-permissions.decorator';
import { IS_PUBLIC_KEY } from './decorators/public-route.decorator';

/**
 * The guard reads two independent pieces of route metadata off the same
 * reflector, so the stub has to key on which one is being asked for —
 * a single `mockReturnValue` would make every route public.
 */
const reflectorReturning = (metadata: {
  isPublic?: boolean;
  permissions?: string[];
}) =>
  ({
    getAllAndOverride: jest.fn((key: string) =>
      key === IS_PUBLIC_KEY
        ? metadata.isPublic
        : key === PERMISSIONS_KEY
          ? metadata.permissions
          : undefined,
    ),
  }) as unknown as Reflector;

const contextWith = (request: Record<string, unknown>) =>
  ({
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () => undefined,
    getClass: () => undefined,
  }) as unknown as ExecutionContext;

/** Runs the guard for a route requiring `required`, for a user holding `held`. */
const check = (required: string[], held: string[] | undefined | null) => {
  const guard = new RequirePermissionGuard(
    reflectorReturning({ isPublic: false, permissions: required }),
  );
  const user = held === undefined ? undefined : { id: 1, permissions: held };
  return () => guard.canActivate(contextWith({ user }));
};

describe('RequirePermissionGuard', () => {
  describe('exact matches', () => {
    it('allows a user holding exactly the required code', () => {
      expect(check(['US_R'], ['US_R'])()).toBe(true);
    });

    it('allows when the required code sits among several held ones', () => {
      expect(check(['PO_W'], ['US_R', 'PO_W', 'FP_R'])()).toBe(true);
    });

    it('refuses a user holding an unrelated code', () => {
      expect(check(['US_W'], ['PO_W'])).toThrow(ForbiddenException);
    });

    it('requires every code when a route declares more than one', () => {
      expect(check(['US_R', 'PO_R'], ['US_R', 'PO_R'])()).toBe(true);
      expect(check(['US_R', 'PO_R'], ['US_R'])).toThrow(ForbiddenException);
    });
  });

  describe('the _RW shorthand', () => {
    it('satisfies both _R and _W', () => {
      expect(check(['US_R'], ['US_RW'])()).toBe(true);
      expect(check(['US_W'], ['US_RW'])()).toBe(true);
    });

    // The asymmetry is the point: read access must never imply write.
    it('does not let _R satisfy _W', () => {
      expect(check(['US_W'], ['US_R'])).toThrow(ForbiddenException);
    });

    it('does not let _W satisfy _R', () => {
      expect(check(['US_R'], ['US_W'])).toThrow(ForbiddenException);
    });

    it("does not let one module's _RW satisfy another module's code", () => {
      // The escalation this shorthand could have introduced: a shop manager
      // with PR_RW must not thereby hold US_R.
      expect(check(['US_R'], ['PR_RW'])).toThrow(ForbiddenException);
    });

    it('does not expand _RW itself into an unrelated suffix', () => {
      expect(check(['US_X'], ['US_RW'])).toThrow(ForbiddenException);
      expect(check(['US_RW'], ['US_R', 'US_W'])).toThrow(ForbiddenException);
    });

    // Split on the *last* underscore. `split('_')` read `PRINT_JOB_R` as base
    // `PRINT` / type `JOB`, so the holder of `PRINT_JOB_RW` was refused their
    // own read. No seeded code has two underscores today — which is exactly
    // why this would have shipped silently the first day one did.
    it('handles a code with more than one underscore', () => {
      expect(check(['PRINT_JOB_R'], ['PRINT_JOB_RW'])()).toBe(true);
      expect(check(['PRINT_JOB_W'], ['PRINT_JOB_RW'])()).toBe(true);
      expect(check(['PRINT_JOB_W'], ['PRINT_JOB_R'])).toThrow(
        ForbiddenException,
      );
      // And the expansion must stay anchored to the whole prefix: holding
      // `PRINT_RW` is not holding `PRINT_JOB_RW`.
      expect(check(['PRINT_JOB_R'], ['PRINT_RW'])).toThrow(ForbiddenException);
    });

    it('does not treat a leading underscore as a base', () => {
      expect(check(['_R'], ['_RW'])).toThrow(ForbiddenException);
    });
  });

  describe('missing or empty identity', () => {
    it('refuses when the request carries no user', () => {
      expect(check(['US_R'], undefined)).toThrow(ForbiddenException);
    });

    it('refuses a user whose permissions array is absent', () => {
      const guard = new RequirePermissionGuard(
        reflectorReturning({ isPublic: false, permissions: ['US_R'] }),
      );
      expect(() => guard.canActivate(contextWith({ user: { id: 1 } }))).toThrow(
        ForbiddenException,
      );
    });

    // An empty array is a user with no grants, not a user to wave through —
    // `every` over an empty *required* list returns true, and confusing the
    // two directions is how a permission check inverts.
    it('refuses a user holding an empty permissions array', () => {
      expect(check(['US_R'], [])).toThrow(ForbiddenException);
    });
  });

  describe('routes that declare no permissions', () => {
    it.each([
      ['no metadata', undefined],
      ['an empty list', [] as string[]],
    ])('allows a route with %s', (_label, permissions) => {
      const guard = new RequirePermissionGuard(
        reflectorReturning({ isPublic: false, permissions }),
      );
      // This guard only enforces codes; whether the route needs a session at
      // all is AuthGuard's decision, and the route inventory in
      // src/access-control.spec.ts is what pins down which routes have one.
      expect(guard.canActivate(contextWith({}))).toBe(true);
    });

    it('short-circuits a @Public() route before looking at the user', () => {
      const reflector = reflectorReturning({
        isPublic: true,
        permissions: ['US_R'],
      });
      const guard = new RequirePermissionGuard(reflector);

      expect(guard.canActivate(contextWith({}))).toBe(true);
    });
  });
});

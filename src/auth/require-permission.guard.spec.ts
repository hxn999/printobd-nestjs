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
      expect(check(['USER_READ'], ['USER_READ'])()).toBe(true);
    });

    it('allows when the required code sits among several held ones', () => {
      expect(check(['PRINT_ORDER_WRITE'], ['USER_READ', 'PRINT_ORDER_WRITE', 'FILE_PROCESS_READ'])()).toBe(true);
    });

    it('refuses a user holding an unrelated code', () => {
      expect(check(['USER_WRITE'], ['PRINT_ORDER_WRITE'])).toThrow(ForbiddenException);
    });

    it('requires every code when a route declares more than one', () => {
      expect(check(['USER_READ', 'PRINT_ORDER_READ'], ['USER_READ', 'PRINT_ORDER_READ'])()).toBe(true);
      expect(check(['USER_READ', 'PRINT_ORDER_READ'], ['USER_READ'])).toThrow(ForbiddenException);
    });
  });

  describe('the _RW shorthand', () => {
    it('satisfies both _R and _W', () => {
      expect(check(['USER_READ'], ['USER_READ_WRITE'])()).toBe(true);
      expect(check(['USER_WRITE'], ['USER_READ_WRITE'])()).toBe(true);
    });

    // The asymmetry is the point: read access must never imply write.
    it('does not let _R satisfy _W', () => {
      expect(check(['USER_WRITE'], ['USER_READ'])).toThrow(ForbiddenException);
    });

    it('does not let _W satisfy _R', () => {
      expect(check(['USER_READ'], ['USER_WRITE'])).toThrow(ForbiddenException);
    });

    it("does not let one module's _RW satisfy another module's code", () => {
      // The escalation this shorthand could have introduced: a shop manager
      // with PRINTER_READ_WRITE must not thereby hold USER_READ.
      expect(check(['USER_READ'], ['PRINTER_READ_WRITE'])).toThrow(ForbiddenException);
    });

    it('does not expand _RW itself into an unrelated suffix', () => {
      expect(check(['US_X'], ['USER_READ_WRITE'])).toThrow(ForbiddenException);
      expect(check(['USER_READ_WRITE'], ['USER_READ', 'USER_WRITE'])).toThrow(ForbiddenException);
    });

    // Split on the *last* underscore. `split('_')` read `PRINT_ORDER_READ` as
    // base `PRINT` / type `ORDER_READ`, so the holder of
    // `PRINT_ORDER_READ_WRITE` was refused their own read. Verbose module
    // names like `PRINT_ORDER` have multiple underscores, which is exactly
    // why this matters.
    it('handles a code with more than one underscore', () => {
      expect(check(['PRINT_ORDER_READ'], ['PRINT_ORDER_READ_WRITE'])()).toBe(true);
      expect(check(['PRINT_ORDER_WRITE'], ['PRINT_ORDER_READ_WRITE'])()).toBe(true);
      expect(check(['PRINT_ORDER_WRITE'], ['PRINT_ORDER_READ'])).toThrow(
        ForbiddenException,
      );
      // And the expansion must stay anchored to the whole prefix: holding
      // `PRINT_READ_WRITE` is not holding `PRINT_ORDER_READ_WRITE`.
      expect(check(['PRINT_ORDER_READ'], ['PRINT_READ_WRITE'])).toThrow(ForbiddenException);
    });

    it('does not treat a leading underscore as a base', () => {
      expect(check(['_READ'], ['_READ_WRITE'])).toThrow(ForbiddenException);
    });
  });

  describe('missing or empty identity', () => {
    it('refuses when the request carries no user', () => {
      expect(check(['USER_READ'], undefined)).toThrow(ForbiddenException);
    });

    it('refuses a user whose permissions array is absent', () => {
      const guard = new RequirePermissionGuard(
        reflectorReturning({ isPublic: false, permissions: ['USER_READ'] }),
      );
      expect(() => guard.canActivate(contextWith({ user: { id: 1 } }))).toThrow(
        ForbiddenException,
      );
    });

    // An empty array is a user with no grants, not a user to wave through —
    // `every` over an empty *required* list returns true, and confusing the
    // two directions is how a permission check inverts.
    it('refuses a user holding an empty permissions array', () => {
      expect(check(['USER_READ'], [])).toThrow(ForbiddenException);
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
        permissions: ['USER_READ'],
      });
      const guard = new RequirePermissionGuard(reflector);

      expect(guard.canActivate(contextWith({}))).toBe(true);
    });
  });
});

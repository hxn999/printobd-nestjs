/**
 * Tier 1 — access control (docs/hardening-plan.md).
 *
 * Three findings in the plan (#1, #4, #7) were the same mistake made three
 * times: a controller shipped with no guard, or with a guard that read the
 * caller's identity from something the caller controls. The per-service specs
 * written alongside those fixes assert that the right `where` clause is handed
 * to Prisma; this suite asserts the two things those cannot.
 *
 *  1. **Every route is accounted for.** The table below is enumerated against
 *     the routes Nest actually registers. A new controller or a new handler
 *     that is not classified here fails the test — which is the mechanism that
 *     stops a fourth unguarded module from shipping.
 *
 *  2. **The clause actually excludes the other tenant.** The owner-scoped
 *     services run against an in-memory Prisma holding real fixture rows, so
 *     "user B cannot read user A's order" is answered by a query returning
 *     nothing, not by an assertion that a filter object was constructed.
 *
 * See src/test/access-control-harness.ts for what is and is not mirrored from
 * main.ts.
 */

import request from 'supertest';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';

import { AuthGuard } from './auth/auth.guard';
import { PublicAuthGuard } from './auth/public-auth.guard';
import { RequirePermissionGuard } from './auth/require-permission.guard';
import { PERMISSIONS_KEY } from './auth/decorators/require-permissions.decorator';
import { IS_PUBLIC_KEY } from './auth/decorators/public-route.decorator';
import { generateAnonId } from './common/guest-session';
import {
  ALL_CONTROLLERS,
  createAccessControlHarness,
  Harness,
} from './test/access-control-harness';

// `csrf-csrf` reads this lazily on the first /csrf-token call.
process.env.CSRF_SECRET ??= 'access-control-spec-csrf-secret-32-chars-x';

/**
 * How a route is meant to be reachable.
 *
 * - `public`     — no identity required at all (login, the gateway callbacks,
 *                  the health probe).
 * - `auth`       — any signed-in user; no permission code.
 * - `session`    — signed-in user *or* guest cookie, and the service then
 *                  scopes every row to that identity (`@Owner()`).
 * - `<CODE>`     — signed-in user holding that permission.
 */
type Access = 'public' | 'auth' | 'session' | { permission: string };

type RouteSpec = {
  method: 'get' | 'post' | 'patch' | 'delete';
  /** Registered path, with the `api` prefix and concrete params filled in. */
  path: string;
  /** Path template as declared on the controller, for the completeness check. */
  template: string;
  controller: string;
  handler: string;
  access: Access;
  /** Body sent for the permission matrix; irrelevant to the guard decision. */
  body?: Record<string, unknown>;
};

const R = (
  controller: string,
  handler: string,
  method: RouteSpec['method'],
  template: string,
  path: string,
  access: Access,
  body?: Record<string, unknown>,
): RouteSpec => ({ controller, handler, method, template, path, access, body });

/**
 * THE TABLE. Every route the application exposes, and how it is meant to be
 * reachable. Adding a route without adding a line here fails
 * "the table covers exactly the routes Nest registers".
 */
// prettier-ignore
const ROUTES: RouteSpec[] = [
  // --- unauthenticated by design -------------------------------------------
  R('AppController',          'getHello',          'get',    '/',                 '/api',                               'public'),
  R('AppController',          'getCsrfToken',      'get',    'csrf-token',        '/api/csrf-token',                    'public'),
  R('HealthController',       'check',             'get',    '/',                 '/health',                            'public'),

  R('AuthController',         'login',             'post',   'login',             '/api/auth/login',                    'public'),
  R('AuthController',         'logOut',            'delete', 'logout',            '/api/auth/logout',                   'public'),
  R('AuthController',         'refreshAccessToken','post',   'refresh',           '/api/auth/refresh',                  'public'),
  R('AuthController',         'forgotPassword',    'post',   'forgot-password',   '/api/auth/forgot-password',          'public'),
  R('AuthController',         'resetPassword',     'post',   'reset-password',    '/api/auth/reset-password',           'public'),
  R('AuthController',         'googleLogin',       'post',   'google',            '/api/auth/google',                   'public'),

  // aamarPay redirects/callbacks. Unauthenticated on purpose - #8/#9 make the
  // body decide nothing, so there is no privilege here to protect.
  R('PaymentsController',     'paymentSuccess',    'post',   'success',           '/api/payments/success',              'public'),
  R('PaymentsController',     'failedPayment',     'post',   'fail',              '/api/payments/fail',                 'public'),
  R('PaymentsController',     'canceledPayment',   'post',   'cancel',            '/api/payments/cancel',               'public'),
  R('PaymentsController',     'aamarPayIPN',       'post',   'ipn',               '/api/payments/ipn',                  'public'),

  // Explicitly @Public() on an otherwise guarded controller - the storefront
  // needs the campus list before anyone signs in.
  R('VarsityController',      'findAll',           'get',    '/',                 '/api/varsity',                       'public'),

  // --- any signed-in user --------------------------------------------------
  R('AuthController',         'getCurrentUser',    'get',    'me',                '/api/auth/me',                       'auth'),
  R('AuthController',         'changePassword',    'post',   'change-password',   '/api/auth/change-password',          'auth'),
  R('PrintOrderController',   'findPrinterOrders', 'get',    'my-printer-orders', '/api/print-order/my-printer-orders', 'auth'),
  R('PrintOrderController',   'updateStatus',      'post',   'update-status',     '/api/print-order/update-status',     'auth'),

  // --- owner-scoped: signed-in user or guest session -----------------------
  R('PaymentsController',     'initialize',        'post',   'init',              '/api/payments/init',                 'session'),

  R('FileProcessController',  'create',            'post',   '/',                 '/api/file-process',                  'session'),
  R('FileProcessController',  'findMine',          'get',    'mine',              '/api/file-process/mine',             'session'),
  R('FileProcessController',  'findOne',           'get',    ':id',               '/api/file-process/1',                'session'),
  R('FileProcessController',  'getDownloadUrl',    'get',    ':id/download-url',  '/api/file-process/1/download-url',   'session'),
  R('FileProcessController',  'remove',            'delete', ':id',               '/api/file-process/1',                'session'),
  R('FileProcessController',  'getStatus',         'post',   'status',            '/api/file-process/status',           'session'),

  R('PrintController',        'findMine',          'get',    'mine',              '/api/print/mine',                    'session'),
  R('PrintController',        'findOne',           'get',    ':id',               '/api/print/1',                       'session'),

  R('PrintOrderController',   'create',            'post',   '/',                 '/api/print-order',                   'session'),
  R('PrintOrderController',   'findMine',          'get',    'my-prints',         '/api/print-order/my-prints',         'session'),
  R('PrintOrderController',   'findOne',           'get',    ':id',               '/api/print-order/1',                 'session'),

  // --- permission-gated ----------------------------------------------------
  R('FileProcessController',  'findAll',           'get',    '/',                 '/api/file-process',                  { permission: 'FP_R' }),
  R('PrintController',        'findAll',           'get',    '/',                 '/api/print',                         { permission: 'PT_R' }),
  R('PrintOrderController',   'findAll',           'get',    '/',                 '/api/print-order',                   { permission: 'PO_R' }),

  R('PrintingPointController','create',            'post',   '/',                 '/api/printing-point',                { permission: 'PP_W' }, { varsityId: 1, name: 'x' }),
  R('PrintingPointController','findAll',           'get',    '/',                 '/api/printing-point',                { permission: 'PP_R' }),
  R('PrintingPointController','findOne',           'get',    ':id',               '/api/printing-point/1',              { permission: 'PP_R' }),
  R('PrintingPointController','update',            'patch',  ':id',               '/api/printing-point/1',              { permission: 'PP_W' }, { name: 'x' }),
  R('PrintingPointController','remove',            'delete', ':id',               '/api/printing-point/1',              { permission: 'PP_W' }),

  R('VarsityController',      'create',            'post',   '/',                 '/api/varsity',                       { permission: 'VS_W' }, { name: 'x' }),
  R('VarsityController',      'findOne',           'get',    ':id',               '/api/varsity/1',                     { permission: 'VS_R' }),
  R('VarsityController',      'update',            'patch',  ':id',               '/api/varsity/1',                     { permission: 'VS_W' }, { name: 'x' }),
  R('VarsityController',      'remove',            'delete', ':id',               '/api/varsity/1',                     { permission: 'VS_W' }),

  R('PrinterController',      'create',            'post',   '/',                 '/api/printer',                       { permission: 'PR_W' }, { printingPointId: 1, name: 'x' }),
  R('PrinterController',      'findAll',           'get',    '/',                 '/api/printer',                       { permission: 'PR_R' }),
  R('PrinterController',      'findOne',           'get',    ':id',               '/api/printer/1',                     { permission: 'PR_R' }),
  R('PrinterController',      'update',            'patch',  ':id',               '/api/printer/1',                     { permission: 'PR_W' }, { name: 'x' }),
  R('PrinterController',      'remove',            'delete', ':id',               '/api/printer/1',                     { permission: 'PR_W' }),

  R('PermissionController',   'create',            'post',   '/',                 '/api/permission',                    { permission: 'PN_W' }, { code: 'XX_R', module: 'X' }),
  R('PermissionController',   'findAll',           'get',    '/',                 '/api/permission',                    { permission: 'PN_R' }),
  R('PermissionController',   'findOne',           'get',    ':id',               '/api/permission/1',                  { permission: 'PN_R' }),
  R('PermissionController',   'update',            'patch',  ':id',               '/api/permission/1',                  { permission: 'PN_W' }, { module: 'X' }),
  R('PermissionController',   'remove',            'delete', ':id',               '/api/permission/1',                  { permission: 'PN_W' }),

  R('RoleController',         'create',            'post',   '/',                 '/api/role',                          { permission: 'RL_W' }, { name: 'r', code: 'R' }),
  R('RoleController',         'findAll',           'get',    '/',                 '/api/role',                          { permission: 'RL_R' }),
  R('RoleController',         'findOne',           'get',    ':name',             '/api/role/admin',                    { permission: 'RL_R' }),
  R('RoleController',         'update',            'patch',  ':name',             '/api/role/admin',                    { permission: 'RL_W' }, { description: 'x' }),
  R('RoleController',         'remove',            'delete', ':name',             '/api/role/admin',                    { permission: 'RL_W' }),

  R('UserController',         'create',            'post',   '/',                 '/api/user',                          { permission: 'US_W' }, { email: 'a@b.co', fullName: 'A', password: 'Aa1!aaaa' }),
  R('UserController',         'findAll',           'get',    '/',                 '/api/user',                          { permission: 'US_R' }),
  R('UserController',         'findOne',           'get',    ':id',               '/api/user/1',                        { permission: 'US_R' }),
  R('UserController',         'update',            'patch',  ':id',               '/api/user/1',                        { permission: 'US_W' }, { fullName: 'A' }),
  R('UserController',         'remove',            'delete', ':id',               '/api/user/1',                        { permission: 'US_W' }),
  R('UserController',         'updateStatus',      'patch',  ':id/status',        '/api/user/1/status',                 { permission: 'US_W' }, { isActive: false }),
  R('UserController',         'adminResetPassword','patch',  ':id/password',      '/api/user/1/password',               { permission: 'US_W' }, { newPassword: 'Aa1!aaaa' }),
];

const DENIED = [401, 403];

function guardsOf(controller: any, handler: string): any[] {
  return [
    ...(Reflect.getMetadata(GUARDS_METADATA, controller) ?? []),
    ...(Reflect.getMetadata(GUARDS_METADATA, controller.prototype[handler]) ??
      []),
  ];
}

function isPublicRoute(controller: any, handler: string): boolean {
  return (
    Reflect.getMetadata(IS_PUBLIC_KEY, controller.prototype[handler]) ===
      true || Reflect.getMetadata(IS_PUBLIC_KEY, controller) === true
  );
}

/** Every key anywhere in a JSON tree, arrays included. */
function deepKeys(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    value.forEach((v) => deepKeys(v, out));
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      deepKeys(v, out);
    }
  }
  return out;
}

describe('Tier 1 — access control', () => {
  let harness: Harness;
  let http: () => request.Agent;

  beforeAll(async () => {
    harness = await createAccessControlHarness();
    http = () => request(harness.app.getHttpServer());
  });

  afterAll(async () => {
    await harness.app.close();
  });

  // ==========================================================================
  // 1. The table is complete
  // ==========================================================================

  describe('route inventory', () => {
    /** Routes as Nest registers them, read back off the controller metadata. */
    const registered = ALL_CONTROLLERS.flatMap((controller) => {
      const base = Reflect.getMetadata(PATH_METADATA, controller) as string;
      return Object.getOwnPropertyNames(controller.prototype)
        .filter((name) => name !== 'constructor')
        .filter(
          (name) =>
            Reflect.getMetadata(METHOD_METADATA, controller.prototype[name]) !==
            undefined,
        )
        .map((handler) => {
          const method = Reflect.getMetadata(
            METHOD_METADATA,
            controller.prototype[handler],
          ) as RequestMethod;
          return {
            controller: controller.name,
            handler,
            base,
            template: Reflect.getMetadata(
              PATH_METADATA,
              controller.prototype[handler],
            ) as string,
            method: RequestMethod[method].toLowerCase(),
          };
        });
    });

    it('found routes to check (the scan is not vacuous)', () => {
      expect(registered.length).toBeGreaterThan(40);
    });

    it('the table covers exactly the routes Nest registers', () => {
      const key = (r: { controller: string; handler: string }) =>
        `${r.controller}.${r.handler}`;

      const registeredKeys = registered.map(key).sort();
      const tableKeys = ROUTES.map(key).sort();

      // Reported as a set difference so the failure names the offending
      // handler rather than dumping two 60-element arrays.
      const missing = registeredKeys.filter((k) => !tableKeys.includes(k));
      const stale = tableKeys.filter((k) => !registeredKeys.includes(k));

      expect({ missing, stale }).toEqual({ missing: [], stale: [] });
    });

    it('the table records each route under the method and path Nest uses', () => {
      for (const route of ROUTES) {
        const found = registered.find(
          (r) =>
            r.controller === route.controller && r.handler === route.handler,
        )!;
        expect({
          handler: `${route.controller}.${route.handler}`,
          method: found.method,
          template: found.template,
        }).toEqual({
          handler: `${route.controller}.${route.handler}`,
          method: route.method,
          template: route.template,
        });
      }
    });
  });

  // ==========================================================================
  // 2. Declared guards match the classification
  // ==========================================================================

  describe('declared guards', () => {
    const controllerByName = new Map(
      ALL_CONTROLLERS.map((c) => [c.name, c as any]),
    );

    it.each(
      ROUTES.filter(
        (r) => typeof r.access === 'object' || r.access === 'auth',
      ).map((r) => [`${r.controller}.${r.handler}`, r] as const),
    )('%s requires a verified JWT (AuthGuard)', (_name, route) => {
      const guards = guardsOf(
        controllerByName.get(route.controller),
        route.handler,
      );
      expect(guards).toContain(AuthGuard);
      expect(
        isPublicRoute(controllerByName.get(route.controller), route.handler),
      ).toBe(false);
    });

    it.each(
      ROUTES.filter((r) => typeof r.access === 'object').map(
        (r) => [`${r.controller}.${r.handler}`, r] as const,
      ),
    )('%s declares the permission the table says', (_name, route) => {
      const controller = controllerByName.get(route.controller);
      const guards = guardsOf(controller, route.handler);
      expect(guards).toContain(RequirePermissionGuard);
      expect(
        Reflect.getMetadata(
          PERMISSIONS_KEY,
          controller.prototype[route.handler],
        ),
      ).toEqual([(route.access as { permission: string }).permission]);
    });

    it.each(
      ROUTES.filter((r) => r.access === 'session').map(
        (r) => [`${r.controller}.${r.handler}`, r] as const,
      ),
    )('%s is owner-scoped behind PublicAuthGuard', (_name, route) => {
      const guards = guardsOf(
        controllerByName.get(route.controller),
        route.handler,
      );
      expect(guards).toContain(PublicAuthGuard);
    });

    /**
     * The inverse of the checks above, and the one that matters most: a route
     * classified `public` here is a route anyone on the internet can call, so
     * the list of them is pinned rather than derived.
     */
    it('exactly these routes are unauthenticated', () => {
      const publicRoutes = ROUTES.filter((r) => r.access === 'public').map(
        (r) => `${r.method.toUpperCase()} ${r.path}`,
      );
      expect(publicRoutes.sort()).toEqual(
        [
          'GET /api',
          'GET /api/csrf-token',
          'GET /api/varsity',
          'GET /health',
          'POST /api/auth/forgot-password',
          'POST /api/auth/google',
          'POST /api/auth/login',
          'POST /api/auth/refresh',
          'POST /api/auth/reset-password',
          'POST /api/payments/cancel',
          'POST /api/payments/fail',
          'POST /api/payments/ipn',
          'POST /api/payments/success',
          'DELETE /api/auth/logout',
        ].sort(),
      );
    });
  });

  // ==========================================================================
  // 3. The (a)/(b)/(c) matrix, over HTTP
  // ==========================================================================

  describe('permission matrix', () => {
    const gated = ROUTES.filter(
      (r) => typeof r.access === 'object',
    ) as (RouteSpec & { access: { permission: string } })[];

    const send = (route: RouteSpec, cookie?: string) => {
      const req = http()[route.method](route.path);
      if (cookie) req.set('Cookie', cookie);
      return req.send(route.body ?? {});
    };

    it.each(
      gated.map((r) => [`${r.method.toUpperCase()} ${r.path}`, r] as const),
    )('%s — (a) no cookie is 401', async (_name, route) => {
      const res = await send(route);
      expect(res.status).toBe(401);
    });

    it.each(
      gated.map((r) => [`${r.method.toUpperCase()} ${r.path}`, r] as const),
    )(
      '%s — (b) a session without the permission is 403',
      async (_name, route) => {
        const cookie = await harness.userCookie(1, ['SOMETHING_ELSE_R']);
        const res = await send(route, cookie);
        expect(res.status).toBe(403);
      },
    );

    it.each(
      gated.map((r) => [`${r.method.toUpperCase()} ${r.path}`, r] as const),
    )('%s — (c) a session holding it is not refused', async (_name, route) => {
      const cookie = await harness.userCookie(1, [route.access.permission]);
      const res = await send(route, cookie);
      expect(DENIED).not.toContain(res.status);
    });

    it.each(
      gated.map((r) => [`${r.method.toUpperCase()} ${r.path}`, r] as const),
    )('%s — X_RW satisfies X_R and X_W', async (_name, route) => {
      const base = route.access.permission.replace(/_(R|W)$/, '_RW');
      const cookie = await harness.userCookie(1, [base]);
      const res = await send(route, cookie);
      expect(DENIED).not.toContain(res.status);
    });

    it('a forged JWT signed with another secret is refused', async () => {
      const res = await http()
        .get('/api/user')
        .set(
          'Cookie',
          'accessToken=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.' +
            'eyJpZCI6MSwicGVybWlzc2lvbnMiOlsiVVNfUlciXX0.' +
            'not-a-valid-signature',
        );
      expect(res.status).toBe(401);
    });

    it('a user with no cached/known permissions is refused, not waved through', async () => {
      // Permissions are resolved per-request from PermissionsCacheService,
      // not read off the token (see auth.guard.ts) — so the equivalent of
      // "no permissions array" is a userId nothing has ever registered a
      // permission set for. A fresh id (never passed to `userCookie`) is
      // exactly that; the harness's PermissionsCacheService stub resolves it
      // to `[]`, same as a real cache/DB miss would for an unknown user.
      const jwt = harness.app.get(JwtService);
      const token = await jwt.signAsync({ id: 999_999, roles: [] });
      const res = await http()
        .get('/api/user')
        .set('Cookie', `accessToken=${token}`);
      expect(res.status).toBe(403);
    });
  });

  describe('authenticated-only routes', () => {
    const authed = ROUTES.filter((r) => r.access === 'auth');

    it.each(
      authed.map((r) => [`${r.method.toUpperCase()} ${r.path}`, r] as const),
    )('%s — no cookie is 401', async (_name, route) => {
      const res = await http()
        [route.method](route.path)
        .send(route.body ?? {});
      expect(res.status).toBe(401);
    });
  });

  describe('owner-scoped routes refuse a caller with no identity at all', () => {
    const session = ROUTES.filter((r) => r.access === 'session');

    /**
     * `PublicAuthGuard` lets a guest through by design, so the refusal has to
     * come from the service. "Guest allowed" must never collapse into
     * "identity optional" — that was the shape of #1 and #7.
     */
    it.each(
      session.map((r) => [`${r.method.toUpperCase()} ${r.path}`, r] as const),
    )('%s is not 2xx without a session', async (_name, route) => {
      const res = await http()
        [route.method](route.path)
        .send(route.body ?? { fileProcessIds: [1], printOrderId: 1 });
      expect(res.status).toBeGreaterThanOrEqual(400);
    });
  });

  describe('public routes are actually reachable', () => {
    const publics = ROUTES.filter((r) => r.access === 'public');

    it.each(
      publics.map((r) => [`${r.method.toUpperCase()} ${r.path}`, r] as const),
    )('%s is not refused for lack of a session', async (_name, route) => {
      const res = await http()
        [route.method](route.path)
        .send(route.body ?? {});
      expect(DENIED).not.toContain(res.status);
    });
  });

  // ==========================================================================
  // 4. IDOR — the clause has to exclude the other tenant, not merely exist
  // ==========================================================================

  describe('tenant isolation', () => {
    const ALICE = 1;
    const BOB = 2;
    const SHOP_OPERATOR = 3;
    const guestA = generateAnonId();
    const guestB = generateAnonId();

    let aliceCookie: string;
    let bobCookie: string;
    let shopCookie: string;

    beforeEach(async () => {
      harness.prisma.reset();

      harness.prisma.seed('user', [
        {
          id: ALICE,
          email: 'alice@example.com',
          fullName: 'Alice',
          password: 'hash-alice',
          isActive: true,
          createdAt: new Date('2026-01-01'),
        },
        {
          id: BOB,
          email: 'bob@example.com',
          fullName: 'Bob',
          password: 'hash-bob',
          isActive: true,
          createdAt: new Date('2026-01-02'),
        },
        {
          id: SHOP_OPERATOR,
          email: 'shop@example.com',
          fullName: 'Shop',
          password: 'hash-shop',
          isActive: true,
          createdAt: new Date('2026-01-03'),
        },
      ]);
      harness.prisma.seed('role', [
        { name: 'admin', code: 'ADMIN', description: null },
      ]);
      harness.prisma.seed('userRole', [{ userId: ALICE, roleId: 'admin' }]);
      harness.prisma.seed('printer', [
        {
          id: 1,
          printingPointId: 1,
          name: 'Shop A',
          connectedUserId: SHOP_OPERATOR,
        },
      ]);

      // Alice's paid order, and the guest's unpaid one.
      harness.prisma.seed('printOrder', [
        {
          id: 10,
          userId: ALICE,
          anonId: null,
          printerId: 1,
          name: 'alice order',
          status: 'RECEIVED',
          platformFee: 1,
          createdAt: new Date('2026-02-01'),
        },
        {
          id: 11,
          userId: null,
          anonId: guestA,
          printerId: 1,
          name: 'guest order',
          status: 'AWAITING_PAYMENT',
          platformFee: 1,
          createdAt: new Date('2026-02-02'),
        },
      ]);
      harness.prisma.seed('paymentTransaction', [
        {
          id: 500,
          userId: ALICE,
          printOrderId: 10,
          kind: 'ONE_TIME',
          gateway: 'AAMARPAY',
          amount: 51,
          currency: 'BDT',
          tranId: 'tx-10',
          status: 'SUCCESS',
        },
      ]);
      harness.prisma.seed('fileProcess', [
        {
          id: 100,
          userId: ALICE,
          anonId: null,
          jobId: 'job-100',
          fileKey: 'uploads/a.pdf',
          fileUrl: null,
          fileName: 'a.pdf',
          inkCoveragePct: [11],
          totalPages: 3,
          status: 'DONE',
          createdAt: new Date('2026-02-01'),
          updatedAt: new Date('2026-02-01'),
        },
        {
          id: 101,
          userId: null,
          anonId: guestA,
          jobId: 'job-101',
          fileKey: 'uploads/b.pdf',
          fileUrl: null,
          fileName: 'b.pdf',
          inkCoveragePct: [11],
          totalPages: 2,
          status: 'DONE',
          createdAt: new Date('2026-02-02'),
          updatedAt: new Date('2026-02-02'),
        },
      ]);
      harness.prisma.seed('print', [
        {
          id: 200,
          printOrderId: 10,
          fileProcessId: 100,
          name: 'a.pdf',
          copies: 1,
          sides: 'SINGLE_SIDED',
          printColor: 'B_W',
          printPages: 'ALL',
          pageRange: null,
          pagesPerSlide: 1,
          cost: 50,
        },
        {
          id: 201,
          printOrderId: 11,
          fileProcessId: 101,
          name: 'b.pdf',
          copies: 1,
          sides: 'SINGLE_SIDED',
          printColor: 'B_W',
          printPages: 'ALL',
          pageRange: null,
          pagesPerSlide: 1,
          cost: 40,
        },
      ]);

      aliceCookie = await harness.userCookie(ALICE);
      bobCookie = await harness.userCookie(BOB);
      shopCookie = await harness.userCookie(SHOP_OPERATOR);
    });

    describe('file-process', () => {
      it('Alice reads her own upload (the control that proves the 404s below mean something)', async () => {
        const res = await http()
          .get('/api/file-process/100')
          .set('Cookie', aliceCookie);
        expect(res.status).toBe(200);
        expect(res.body.id).toBe(100);
      });

      it("Bob gets 404 — not 403 — for Alice's upload", async () => {
        const res = await http()
          .get('/api/file-process/100')
          .set('Cookie', bobCookie);
        // 403 would confirm the row exists, which is an existence oracle over
        // every customer's documents.
        expect(res.status).toBe(404);
      });

      it("Bob cannot delete Alice's upload, and the row survives", async () => {
        const res = await http()
          .delete('/api/file-process/100')
          .set('Cookie', bobCookie);
        expect(res.status).toBe(404);
        expect(
          harness.prisma.table('fileProcess').some((r) => r.id === 100),
        ).toBe(true);
      });

      it("Bob cannot mint a download URL for Alice's document", async () => {
        const res = await http()
          .get('/api/file-process/100/download-url')
          .set('Cookie', bobCookie);
        expect(res.status).toBe(404);
      });

      it('the status poll silently drops ids the caller does not own', async () => {
        const res = await http()
          .post('/api/file-process/status')
          .set('Cookie', bobCookie)
          .send({ fileProcessIds: [100, 101] });
        expect(res.status).toBe(201);
        expect(res.body).toEqual([]);
      });

      it('guest A reads only their own upload', async () => {
        const mine = await http()
          .get('/api/file-process/101')
          .set('Cookie', harness.guestCookie(guestA));
        expect(mine.status).toBe(200);

        const theirs = await http()
          .get('/api/file-process/100')
          .set('Cookie', harness.guestCookie(guestA));
        expect(theirs.status).toBe(404);
      });

      it("guest B cannot read guest A's upload", async () => {
        const res = await http()
          .get('/api/file-process/101')
          .set('Cookie', harness.guestCookie(guestB));
        expect(res.status).toBe(404);
      });

      it('a guest cannot reach a row that has since been claimed by an account', async () => {
        // Alice signs in and her old guest upload is attributed to her.
        const row = harness.prisma
          .table('fileProcess')
          .find((r) => r.id === 101)!;
        row.userId = ALICE;

        const res = await http()
          .get('/api/file-process/101')
          .set('Cookie', harness.guestCookie(guestA));
        expect(res.status).toBe(404);
      });

      it('a client-shaped anonId (not server-issued) is ignored entirely', async () => {
        const res = await http()
          .get('/api/file-process/101')
          .set('Cookie', `anonId=${'11111111-2222-3333-4444-555555555555'}`);
        // The decorator refuses the shape, so there is no identity at all.
        expect(res.status).toBe(403);
      });

      it('the shop printing a paid order may fetch the document', async () => {
        const res = await http()
          .get('/api/file-process/100/download-url')
          .set('Cookie', shopCookie);
        expect(res.status).toBe(200);
      });

      it('the shop loses that access when the order is not paid', async () => {
        harness.prisma
          .table('paymentTransaction')
          .find((p) => p.id === 500)!.status = 'PENDING';

        const res = await http()
          .get('/api/file-process/100/download-url')
          .set('Cookie', shopCookie);
        expect(res.status).toBe(404);
      });
    });

    describe('print', () => {
      it("Bob cannot read a line item of Alice's order", async () => {
        const res = await http().get('/api/print/200').set('Cookie', bobCookie);
        expect(res.status).toBe(404);
      });

      it('Alice can, and the response carries no object key', async () => {
        const res = await http()
          .get('/api/print/200')
          .set('Cookie', aliceCookie);
        expect(res.status).toBe(200);
        const keys = deepKeys(res.body);
        expect(keys).not.toContain('fileKey');
        expect(keys).not.toContain('fileUrl');
      });

      it("guest B cannot read guest A's line item", async () => {
        const res = await http()
          .get('/api/print/201')
          .set('Cookie', harness.guestCookie(guestB));
        expect(res.status).toBe(404);
      });

      it('/print/mine returns only the caller’s own prints', async () => {
        const res = await http()
          .get('/api/print/mine')
          .set('Cookie', bobCookie);
        expect(res.status).toBe(200);
        expect(res.body.data).toEqual([]);
      });
    });

    describe('print-order', () => {
      it("Bob cannot read Alice's order", async () => {
        const res = await http()
          .get('/api/print-order/10')
          .set('Cookie', bobCookie);
        expect(res.status).toBe(404);
      });

      it("guest B cannot read guest A's order", async () => {
        const res = await http()
          .get('/api/print-order/11')
          .set('Cookie', harness.guestCookie(guestB));
        expect(res.status).toBe(404);
      });

      it('guest A can read their own order', async () => {
        const res = await http()
          .get('/api/print-order/11')
          .set('Cookie', harness.guestCookie(guestA));
        expect(res.status).toBe(200);
        expect(res.body.id).toBe(11);
      });

      it('my-prints is scoped to the session, with no way to name another one', async () => {
        const bob = await http()
          .get('/api/print-order/my-prints')
          .set('Cookie', bobCookie);
        expect(bob.body.data).toEqual([]);

        // The `?anonId=` fallback that made #7 exploitable is gone: naming
        // guest A's id in the query buys nothing.
        const spoof = await http()
          .get(`/api/print-order/my-prints?anonId=${guestA}`)
          .set('Cookie', bobCookie);
        expect(spoof.status).toBe(200);
        expect(spoof.body.data).toEqual([]);
      });

      it('guest A sees exactly their own order on my-prints', async () => {
        const res = await http()
          .get('/api/print-order/my-prints')
          .set('Cookie', harness.guestCookie(guestA));
        expect(res.body.data.map((o: any) => o.id)).toEqual([11]);
      });

      it('the shop sees the paid order it prints, and Bob sees nothing', async () => {
        const shop = await http()
          .get('/api/print-order/10')
          .set('Cookie', shopCookie);
        expect(shop.status).toBe(200);

        const bob = await http()
          .get('/api/print-order/10')
          .set('Cookie', bobCookie);
        expect(bob.status).toBe(404);
      });
    });
  });

  // ==========================================================================
  // 5. #18 — no password hash reaches an API client
  // ==========================================================================

  describe('password hashes never leave the API', () => {
    beforeEach(() => {
      harness.prisma.reset();
      harness.prisma.seed('user', [
        {
          id: 1,
          email: 'alice@example.com',
          fullName: 'Alice',
          password: '$2b$10$hash',
          isActive: true,
          createdAt: new Date('2026-01-01'),
        },
      ]);
      harness.prisma.seed('role', [{ name: 'admin', code: 'ADMIN' }]);
      harness.prisma.seed('userRole', [{ userId: 1, roleId: 'admin' }]);
    });

    it('GET /user carries no password key anywhere in the tree', async () => {
      const cookie = await harness.userCookie(1, ['US_R']);
      const res = await http().get('/api/user').set('Cookie', cookie);

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
      expect(deepKeys(res.body)).not.toContain('password');
    });

    it('GET /user/:id carries no password key anywhere in the tree', async () => {
      const cookie = await harness.userCookie(1, ['US_R']);
      const res = await http().get('/api/user/1').set('Cookie', cookie);

      expect(res.status).toBe(200);
      expect(res.body.id).toBe(1);
      expect(deepKeys(res.body)).not.toContain('password');
    });
  });

  // ==========================================================================
  // 6. #17 / #31 — the general PATCH cannot escalate
  // ==========================================================================

  describe('PATCH /user/:id cannot be used to escalate', () => {
    beforeEach(() => {
      harness.prisma.reset();
      harness.prisma.seed('user', [
        {
          id: 1,
          email: 'alice@example.com',
          fullName: 'Alice',
          password: '$2b$10$hash',
          isActive: true,
          createdAt: new Date('2026-01-01'),
        },
      ]);
    });

    it('rejects isActive — deactivation has its own audited endpoint', async () => {
      const cookie = await harness.userCookie(1, ['US_W']);
      const res = await http()
        .patch('/api/user/1')
        .set('Cookie', cookie)
        .send({ isActive: false });

      expect(res.status).toBe(400);
    });

    it('rejects password — admin reset has its own audited endpoint', async () => {
      const cookie = await harness.userCookie(1, ['US_W']);
      const res = await http()
        .patch('/api/user/1')
        .set('Cookie', cookie)
        .send({ password: 'Aa1!aaaa' });

      expect(res.status).toBe(400);
    });

    it('rejects a property that is not on the DTO at all', async () => {
      const cookie = await harness.userCookie(1, ['US_W']);
      const res = await http()
        .patch('/api/user/1')
        .set('Cookie', cookie)
        .send({ fullName: 'Alice', isAdmin: true });

      // #17: forbidNonWhitelisted — unknown keys are a 400, not silently
      // dropped and certainly not passed through to Prisma.
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain('isAdmin');
    });

    it('roles cannot be changed without US_W at all', async () => {
      const cookie = await harness.userCookie(1, ['US_R']);
      const res = await http()
        .patch('/api/user/1')
        .set('Cookie', cookie)
        .send({ roleIds: ['admin'] });

      expect(res.status).toBe(403);
    });

    it('a non-numeric id is a 400, not a 500 from Prisma', async () => {
      const cookie = await harness.userCookie(1, ['US_R']);
      const res = await http().get('/api/user/abc').set('Cookie', cookie);
      expect(res.status).toBe(400);
    });
  });
});

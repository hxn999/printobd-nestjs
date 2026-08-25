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
import { ReleaseRegistryTokenGuard } from './devices/release-registry-token.guard';
import { PERMISSIONS_KEY } from './auth/decorators/require-permissions.decorator';
import { IS_PUBLIC_KEY } from './auth/decorators/public-route.decorator';
import { generateAnonId } from './common/guest-session';
import {
  ALL_CONTROLLERS,
  createAccessControlHarness,
  Harness,
  INSTALLER_FIXTURE,
} from './test/access-control-harness';

// `csrf-csrf` reads this lazily on the first /csrf-token call.
process.env.CSRF_SECRET ??= 'access-control-spec-csrf-secret-32-chars-x';
// ReleaseRegistryTokenGuard reads this per request; unset it would refuse
// everything and the "a valid token is accepted" case could not be written.
process.env.RELEASE_REGISTRY_TOKEN ??= 'access-control-spec-registry-token-32c';
const REGISTRY_TOKEN = process.env.RELEASE_REGISTRY_TOKEN;
// InstallerController reads this per request, same as the guard above.
process.env.PRINTO_INSTALL_KEY ??= 'access-control-spec-install-key-32-chars';
const INSTALL_KEY = process.env.PRINTO_INSTALL_KEY;

/**
 * How a route is meant to be reachable.
 *
 * - `public`     — no identity required at all (login, the gateway callbacks,
 *                  the health probe).
 * - `auth`       — any signed-in user; no permission code.
 * - `session`    — signed-in user *or* guest cookie, and the service then
 *                  scopes every row to that identity (`@Owner()`).
 * - `registry`   — CI's bearer token, not a session at all. Exactly one route
 *                  uses it, and it is the route that distributes executable
 *                  code to the fleet, so it is called out rather than folded
 *                  into `public`.
 * - `install-key` — a shared key in a header, and no session either. Also
 *                  exactly one route: the installer download a machine with no
 *                  credentials at all starts from. Called out rather than
 *                  folded into `public` because it is not public, and rather
 *                  than into `registry` because the key gates a download, not a
 *                  write, and must never grow into fleet admission.
 * - `<CODE>`     — signed-in user holding that permission.
 */
type Access =
  | 'public'
  | 'auth'
  | 'session'
  | 'registry'
  | 'install-key'
  | { permission: string };

type RouteSpec = {
  /** `all` is the installer route: it answers 405 itself rather than 404-ing. */
  method: 'get' | 'post' | 'patch' | 'delete' | 'all';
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
  // The same three return legs as a GET. aamarPay only POSTs the success
  // callback; a cancelled or declined payment comes back as a plain browser
  // redirect, and a POST-only route answers that with a 404 the customer sees
  // instead of /your-prints. Public for the same reason as the POSTs above -
  // the request decides nothing, the gateway lookup does.
  R('PaymentsController',     'paymentSuccessRedirect',  'get', 'success',        '/api/payments/success',              'public'),
  R('PaymentsController',     'failedPaymentRedirect',   'get', 'fail',           '/api/payments/fail',                 'public'),
  R('PaymentsController',     'canceledPaymentRedirect', 'get', 'cancel',         '/api/payments/cancel',               'public'),

  // Explicitly @Public() on an otherwise guarded controller - the storefront
  // needs the campus list before anyone signs in.
  R('VarsityController',      'findAll',           'get',    '/',                 '/api/varsity',                       'public'),

  // The price list. Open on purpose: a customer is entitled to know what a
  // print costs before they upload anything. The projection behind it carries
  // prices only - never `note` (why a price changed) or `createdById` (who
  // changed it), which is what makes it safe to leave open.
  R('PricingController',      'getActive',         'get',    'rate-card',         '/api/pricing/rate-card',             'public'),

  // --- any signed-in user --------------------------------------------------
  R('AuthController',         'getCurrentUser',    'get',    'me',                '/api/auth/me',                       'auth'),
  R('AuthController',         'changePassword',    'post',   'change-password',   '/api/auth/change-password',          'auth'),
  R('PrintOrderController',   'findPrinterOrders', 'get',    'my-printer-orders', '/api/print-order/my-printer-orders', 'auth'),
  R('PrintOrderController',   'updateStatus',      'post',   'update-status',     '/api/print-order/update-status',     'auth'),
  R('PrintOrderController',   'reportProgress',    'post',   ':id/progress',      '/api/print-order/1/progress',        'auth'),

  // The print client's unattended machines. They authenticate as the printer
  // account like any other caller — `device_id` in these bodies narrows which
  // machine of that account is talking and authorises nothing.
  R('DeviceController',       'checkIn',           'post',   'checkin',           '/api/devices/checkin',               'auth'),
  R('DeviceController',       'postLogs',          'post',   'logs',              '/api/devices/logs',                  'auth'),
  R('DeviceController',       'postUpdateResult',  'post',   'update-result',     '/api/devices/update-result',         'auth'),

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
  // #4: abandoning an unpaid order releases the uploads locked to it. Owner-only
  // — the shop fulfils orders, it never deletes them.
  R('PrintOrderController',   'cancel',            'delete', ':id',               '/api/print-order/1',                 'session'),

  // The feedback dialog. `session` in the sense that matters here — PublicAuthGuard,
  // and the service scopes the order lookup to whatever identity @Owner() found.
  // Unlike every other line in this block it also *accepts* a caller with no
  // identity at all, storing the row with no order and no owner: someone who
  // bounced off the product before their first print is exactly who this feature
  // exists to hear from. Nothing is read back through this route, so there is no
  // tenancy to leak by allowing it.
  R('FeedbackController',     'create',            'post',   '/',                 '/api/feedback',                      'session', { rating: 5 }),

  // --- CI's bearer token ---------------------------------------------------
  // Registration only. Promotion is the line below it, deliberately behind a
  // human's RBAC permission: building a release and deciding to ship it to
  // every shop are different decisions made by different people.
  R('ReleaseController',      'register',          'post',   '/',                 '/api/devices/releases',              'registry'),

  // --- shared install key, no session --------------------------------------
  // Unprefixed on purpose (main.ts `exclude`): the one-liner published to shop
  // owners has no `/api` in it.
  R('InstallerController',    'serve',             'all',    'installer.sh',      '/installer.sh',                      'install-key'),

  // --- permission-gated ----------------------------------------------------
  R('ReleaseController',      'promote',           'patch',  ':version',          '/api/devices/releases/v1.0.0',       { permission: 'RELEASE_WRITE' }),

  // The fleet read side. Split READ from WRITE on purpose: seeing which build
  // is on which channel, and which machines are running what, is not the same
  // authority as deciding it. `DeviceController.findAll` is also the one route
  // on that controller whose permission guard is per-method — the other three
  // authenticate as the printer account, which holds no RBAC permissions at
  // all, so a class-level decorator would 403 every check-in in the fleet.
  R('ReleaseController',      'findAll',           'get',    '/',                 '/api/devices/releases',              { permission: 'RELEASE_READ' }),
  R('DeviceController',       'findAll',           'get',    '/',                 '/api/devices',                       { permission: 'RELEASE_READ' }),

  R('FileProcessController',  'findAll',           'get',    '/',                 '/api/file-process',                  { permission: 'FILE_PROCESS_READ' }),
  R('PrintController',        'findAll',           'get',    '/',                 '/api/print',                         { permission: 'PRINT_READ' }),
  R('PrintOrderController',   'findAll',           'get',    '/',                 '/api/print-order',                   { permission: 'PRINT_ORDER_READ' }),
  // The cross-tenant *detail* route: per-page ink coverage, the rate card an
  // order was priced by, and the per-side arithmetic behind each charge. Same
  // permission as the listing, and deliberately not a widening of the
  // owner-scoped `GET /print-order/:id` two blocks up.
  R('PrintOrderController',   'findOneForAdmin',   'get',    ':id/details',       '/api/print-order/1/details',          { permission: 'PRINT_ORDER_READ' }),

  // Reading the *active* card is open: a customer is entitled to know the price
  // before they upload anything, and the public projection carries prices only.
  // Everything that can change a price is PRICING_WRITE — activating a card
  // decides what every subsequent customer pays, so it sits with RELEASE_WRITE
  // rather than with the CRUD permissions.
  R('PricingController',      'findAll',           'get',    'rate-cards',        '/api/pricing/rate-cards',            { permission: 'PRICING_READ' }),
  R('PricingController',      'findOne',           'get',    'rate-cards/:id',    '/api/pricing/rate-cards/1',          { permission: 'PRICING_READ' }),
  R('PricingController',      'create',            'post',   'rate-cards',        '/api/pricing/rate-cards',            { permission: 'PRICING_WRITE' }, { platformFee: 1, tier0MaxPct: 10, tier1MaxPct: 50 }),
  R('PricingController',      'update',            'patch',  'rate-cards/:id',    '/api/pricing/rate-cards/1',          { permission: 'PRICING_WRITE' }, { platformFee: 2 }),
  R('PricingController',      'activate',          'post',   'rate-cards/:id/activate', '/api/pricing/rate-cards/1/activate', { permission: 'PRICING_WRITE' }),
  R('PricingController',      'remove',            'delete', 'rate-cards/:id',    '/api/pricing/rate-cards/1',          { permission: 'PRICING_WRITE' }),

  // Cross-tenant: every customer's own words about their orders, so it sits with
  // FILE_PROCESS_READ rather than with the CRUD permissions. There is no write
  // permission in the table because there is no admin write route — customers
  // are the only authors.
  R('FeedbackController',     'findAll',           'get',    '/',                 '/api/feedback',                      { permission: 'FEEDBACK_READ' }),
  R('FeedbackController',     'summary',           'get',    'summary',           '/api/feedback/summary',              { permission: 'FEEDBACK_READ' }),

  R('PrintingPointController','create',            'post',   '/',                 '/api/printing-point',                { permission: 'PRINTING_POINT_WRITE' }, { varsityId: 1, name: 'x' }),
  R('PrintingPointController','findAll',           'get',    '/',                 '/api/printing-point',                { permission: 'PRINTING_POINT_READ' }),
  R('PrintingPointController','findOne',           'get',    ':id',               '/api/printing-point/1',              { permission: 'PRINTING_POINT_READ' }),
  R('PrintingPointController','update',            'patch',  ':id',               '/api/printing-point/1',              { permission: 'PRINTING_POINT_WRITE' }, { name: 'x' }),
  R('PrintingPointController','remove',            'delete', ':id',               '/api/printing-point/1',              { permission: 'PRINTING_POINT_WRITE' }),

  R('VarsityController',      'create',            'post',   '/',                 '/api/varsity',                       { permission: 'VARSITY_WRITE' }, { name: 'x' }),
  R('VarsityController',      'findOne',           'get',    ':id',               '/api/varsity/1',                     { permission: 'VARSITY_READ' }),
  R('VarsityController',      'update',            'patch',  ':id',               '/api/varsity/1',                     { permission: 'VARSITY_WRITE' }, { name: 'x' }),
  R('VarsityController',      'remove',            'delete', ':id',               '/api/varsity/1',                     { permission: 'VARSITY_WRITE' }),

  R('PrinterController',      'create',            'post',   '/',                 '/api/printer',                       { permission: 'PRINTER_WRITE' }, { printingPointId: 1, name: 'x' }),
  R('PrinterController',      'findAll',           'get',    '/',                 '/api/printer',                       { permission: 'PRINTER_READ' }),
  R('PrinterController',      'findOne',           'get',    ':id',               '/api/printer/1',                     { permission: 'PRINTER_READ' }),
  R('PrinterController',      'update',            'patch',  ':id',               '/api/printer/1',                     { permission: 'PRINTER_WRITE' }, { name: 'x' }),
  R('PrinterController',      'addPaper',          'post',   ':id/paper',         '/api/printer/1/paper',               { permission: 'PRINTER_WRITE' }, { addPages: 500 }),
  R('PrinterController',      'addBannerPaper',    'post',   ':id/banner-paper',  '/api/printer/1/banner-paper',        { permission: 'PRINTER_WRITE' }, { addPages: 500 }),
  R('PrinterController',      'remove',            'delete', ':id',               '/api/printer/1',                     { permission: 'PRINTER_WRITE' }),

  // The print client asking which cassette to feed from, and reporting what it
  // fed. 'auth' and not a permission on purpose: the machine signs in as the
  // printer's own account, which holds no RBAC permissions at all, so
  // requiring one would 403 every device in the fleet.
  R('PrinterController',      'nextPaperTray',     'get',    'paper/next-tray',   '/api/printer/paper/next-tray?device_id=d1', 'auth'),
  R('PrinterController',      'consumePaper',      'post',   'paper/consume',     '/api/printer/paper/consume',         'auth', { device_id: 'd1', order_id: 1, idem_key: 'printo:1:1:1:1', cassette: 1, sheets: 2 }),

  R('PermissionController',   'create',            'post',   '/',                 '/api/permission',                    { permission: 'PERMISSION_WRITE' }, { code: 'XX_R', module: 'X' }),
  R('PermissionController',   'findAll',           'get',    '/',                 '/api/permission',                    { permission: 'PERMISSION_READ' }),
  R('PermissionController',   'findOne',           'get',    ':id',               '/api/permission/1',                  { permission: 'PERMISSION_READ' }),
  R('PermissionController',   'update',            'patch',  ':id',               '/api/permission/1',                  { permission: 'PERMISSION_WRITE' }, { module: 'X' }),
  R('PermissionController',   'remove',            'delete', ':id',               '/api/permission/1',                  { permission: 'PERMISSION_WRITE' }),

  R('RoleController',         'create',            'post',   '/',                 '/api/role',                          { permission: 'ROLE_WRITE' }, { name: 'r', code: 'R' }),
  R('RoleController',         'findAll',           'get',    '/',                 '/api/role',                          { permission: 'ROLE_READ' }),
  R('RoleController',         'findOne',           'get',    ':name',             '/api/role/admin',                    { permission: 'ROLE_READ' }),
  R('RoleController',         'update',            'patch',  ':name',             '/api/role/admin',                    { permission: 'ROLE_WRITE' }, { description: 'x' }),
  R('RoleController',         'remove',            'delete', ':name',             '/api/role/admin',                    { permission: 'ROLE_WRITE' }),

  R('UserController',         'create',            'post',   '/',                 '/api/user',                          { permission: 'USER_WRITE' }, { email: 'a@b.co', fullName: 'A', password: 'Aa1!aaaa' }),
  R('UserController',         'findAll',           'get',    '/',                 '/api/user',                          { permission: 'USER_READ' }),
  R('UserController',         'findOne',           'get',    ':id',               '/api/user/1',                        { permission: 'USER_READ' }),
  R('UserController',         'update',            'patch',  ':id',               '/api/user/1',                        { permission: 'USER_WRITE' }, { fullName: 'A' }),
  R('UserController',         'remove',            'delete', ':id',               '/api/user/1',                        { permission: 'USER_WRITE' }),
  R('UserController',         'updateStatus',      'patch',  ':id/status',        '/api/user/1/status',                 { permission: 'USER_WRITE' }, { isActive: false }),
  R('UserController',         'adminResetPassword','patch',  ':id/password',      '/api/user/1/password',               { permission: 'USER_WRITE' }, { newPassword: 'Aa1!aaaa' }),
];

const DENIED = [401, 403];

/** Every table method except `all`, which supertest has no verb for. */
type SupertestMethod = Exclude<RouteSpec['method'], 'all'>;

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

    it.each(
      ROUTES.filter((r) => r.access === 'registry').map(
        (r) => [`${r.controller}.${r.handler}`, r] as const,
      ),
    )('%s is behind the CI registry token, not a session', (_name, route) => {
      const controller = controllerByName.get(route.controller);
      const guards = guardsOf(controller, route.handler);
      expect(guards).toContain(ReleaseRegistryTokenGuard);
      // The distinction that matters: this route must NOT also accept a
      // session, or a signed-in user with no special permission could register
      // a release. It is token-authenticated or nothing.
      expect(guards).not.toContain(AuthGuard);
      expect(isPublicRoute(controller, route.handler)).toBe(false);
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
          'GET /api/payments/cancel',
          'GET /api/payments/fail',
          'GET /api/payments/success',
          'GET /api/pricing/rate-card',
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
      const req = http()[route.method as SupertestMethod](route.path);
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
        const cookie = await harness.userCookie(1, ['SOMETHING_ELSE_READ']);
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
    )('%s — X_READ_WRITE satisfies X_READ and X_WRITE', async (_name, route) => {
      const base = route.access.permission.replace(/_(READ|WRITE)$/, '_READ_WRITE');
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
        [route.method as SupertestMethod](route.path)
        .send(route.body ?? {});
      expect(res.status).toBe(401);
    });
  });

  /**
   * The release registry is the one route in this application that distributes
   * executable code to machines nobody is watching, so its access rules get
   * their own block rather than riding on the generic matrix.
   */
  describe('release registry token', () => {
    const REGISTER = '/api/devices/releases';
    const body = {
      version: 'v1.0.0',
      git_sha: 'abc123',
      artifacts: [
        {
          component: 'client',
          arch: 'linux-arm64',
          sha256: 'a'.repeat(64),
          size: 1024,
          storage_key: 'releases/v1.0.0/printo-client',
        },
        {
          component: 'updater',
          arch: 'linux-arm64',
          sha256: 'b'.repeat(64),
          size: 1024,
          storage_key: 'releases/v1.0.0/printo-updater',
        },
      ],
    };

    it('refuses a request with no Authorization header', async () => {
      const res = await http().post(REGISTER).send(body);
      expect(res.status).toBe(401);
    });

    it('refuses a wrong token', async () => {
      const res = await http()
        .post(REGISTER)
        .set('Authorization', 'Bearer not-the-registry-token-but-32-chars')
        .send(body);
      expect(res.status).toBe(401);
    });

    it('refuses a bare token without the Bearer scheme', async () => {
      const res = await http()
        .post(REGISTER)
        .set('Authorization', REGISTRY_TOKEN)
        .send(body);
      expect(res.status).toBe(401);
    });

    /**
     * A signed-in user — even one holding the permission that *promotes*
     * releases — cannot register one. The two credentials are not
     * interchangeable in either direction, which is the entire reason there are
     * two routes.
     */
    it('refuses a session cookie, including one holding RELEASE_WRITE', async () => {
      const cookie = await harness.userCookie(1, ['RELEASE_WRITE']);
      const res = await http().post(REGISTER).set('Cookie', cookie).send(body);
      expect(res.status).toBe(401);
    });

    it('accepts the configured token', async () => {
      const res = await http()
        .post(REGISTER)
        .set('Authorization', `Bearer ${REGISTRY_TOKEN}`)
        .send(body);
      expect(DENIED).not.toContain(res.status);
    });

    /** And the converse: CI's token cannot reach the promotion route. */
    it('cannot promote a release', async () => {
      const res = await http()
        .patch('/api/devices/releases/v1.0.0')
        .set('Authorization', `Bearer ${REGISTRY_TOKEN}`)
        .send({ channel: 'stable', rollout_percent: 100 });
      expect(res.status).toBe(401);
    });
  });

  /**
   * The installer download, classified `install-key` above. Its own block for
   * the same reason as the registry's: it is reachable with no session at all,
   * so what the key does and does not buy has to be pinned.
   *
   * The refusal *format* is InstallerController's own suite
   * (src/installer/installer.controller.spec.ts). What matters here is that a
   * session is neither sufficient nor relevant, and that the key does not open
   * anything else.
   */
  describe('install key', () => {
    const INSTALLER = '/installer.sh';

    it('refuses a request with no key', async () => {
      const res = await http().get(INSTALLER);
      expect(res.status).toBe(401);
    });

    it('refuses a wrong key', async () => {
      const res = await http().get(INSTALLER).set('X-Install-Key', 'wrong');
      expect(res.status).toBe(401);
    });

    /**
     * Being signed in — as anyone, holding anything — is not a substitute. The
     * gate is the key, and a browser session must not be able to walk through
     * it just by existing.
     */
    it('refuses a session cookie in place of the key', async () => {
      const cookie = await harness.userCookie(1, ['RELEASE_WRITE']);
      const res = await http().get(INSTALLER).set('Cookie', cookie);
      expect(res.status).toBe(401);
    });

    it('accepts the configured key', async () => {
      const res = await http().get(INSTALLER).set('X-Install-Key', INSTALL_KEY);
      expect(res.status).toBe(200);
      expect(res.text).toBe(INSTALLER_FIXTURE);
    });

    /**
     * The key gates the download and nothing else. If this ever starts passing
     * for a fleet route, someone has built admission on a shared secret that is
     * printed in setup instructions.
     */
    it('opens nothing else', async () => {
      const registry = await http()
        .post('/api/devices/releases')
        .set('X-Install-Key', INSTALL_KEY)
        .send({});
      expect(registry.status).toBe(401);

      const checkIn = await http()
        .post('/api/devices/checkin')
        .set('X-Install-Key', INSTALL_KEY)
        .send({});
      expect(checkIn.status).toBe(401);
    });
  });

  describe('owner-scoped routes refuse a caller with no identity at all', () => {
    /**
     * The one route that is `session` and deliberately does NOT refuse.
     *
     * Enumerated rather than derived, because "this endpoint accepts anonymous
     * callers" is precisely the sentence #1 and #7 were written about and it
     * should cost a reviewed diff to add a second one. It is safe here for a
     * reason that does not generalise: nothing is read back through it. The
     * handler writes a rating and a sentence, returns them, and an identity-less
     * caller's row is stored with no order and no owner attached — see
     * feedback.service.spec.ts, which is where that behaviour is pinned.
     */
    const IDENTITY_OPTIONAL = new Set(['POST /api/feedback']);

    const session = ROUTES.filter(
      (r) =>
        r.access === 'session' &&
        !IDENTITY_OPTIONAL.has(`${r.method.toUpperCase()} ${r.path}`),
    );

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

    // The exemption is pinned from both sides: the route is expected to accept
    // an anonymous caller, so silently guarding it later fails here rather than
    // going unnoticed as a "stricter is fine" change that empties the feedback
    // table.
    it('POST /api/feedback accepts an anonymous caller, by design', async () => {
      const res = await http().post('/api/feedback').send({ rating: 5 });
      expect(res.status).toBe(201);
    });

    it('the identity-optional exemption covers only that route', () => {
      expect([...IDENTITY_OPTIONAL]).toEqual(['POST /api/feedback']);
    });
  });

  describe('public routes are actually reachable', () => {
    const publics = ROUTES.filter((r) => r.access === 'public');

    it.each(
      publics.map((r) => [`${r.method.toUpperCase()} ${r.path}`, r] as const),
    )('%s is not refused for lack of a session', async (_name, route) => {
      const res = await http()
        [route.method as SupertestMethod](route.path)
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
      const cookie = await harness.userCookie(1, ['USER_READ']);
      const res = await http().get('/api/user').set('Cookie', cookie);

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
      expect(deepKeys(res.body)).not.toContain('password');
    });

    it('GET /user/:id carries no password key anywhere in the tree', async () => {
      const cookie = await harness.userCookie(1, ['USER_READ']);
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
      const cookie = await harness.userCookie(1, ['USER_WRITE']);
      const res = await http()
        .patch('/api/user/1')
        .set('Cookie', cookie)
        .send({ isActive: false });

      expect(res.status).toBe(400);
    });

    it('rejects password — admin reset has its own audited endpoint', async () => {
      const cookie = await harness.userCookie(1, ['USER_WRITE']);
      const res = await http()
        .patch('/api/user/1')
        .set('Cookie', cookie)
        .send({ password: 'Aa1!aaaa' });

      expect(res.status).toBe(400);
    });

    it('rejects a property that is not on the DTO at all', async () => {
      const cookie = await harness.userCookie(1, ['USER_WRITE']);
      const res = await http()
        .patch('/api/user/1')
        .set('Cookie', cookie)
        .send({ fullName: 'Alice', isAdmin: true });

      // #17: forbidNonWhitelisted — unknown keys are a 400, not silently
      // dropped and certainly not passed through to Prisma.
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain('isAdmin');
    });

    it('roles cannot be changed without USER_WRITE at all', async () => {
      const cookie = await harness.userCookie(1, ['USER_READ']);
      const res = await http()
        .patch('/api/user/1')
        .set('Cookie', cookie)
        .send({ roleIds: ['admin'] });

      expect(res.status).toBe(403);
    });

    it('a non-numeric id is a 400, not a 500 from Prisma', async () => {
      const cookie = await harness.userCookie(1, ['USER_READ']);
      const res = await http().get('/api/user/abc').set('Cookie', cookie);
      expect(res.status).toBe(400);
    });
  });
});

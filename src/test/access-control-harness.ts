/**
 * In-process Nest app for the Tier 1 access-control suite.
 *
 * This is not the smoke test: `test/smoke.e2e-spec.ts` talks HTTP to a built
 * container and can only ask coarse questions. This boots the *real*
 * controllers, the *real* guards, the *real* global `ValidationPipe` and the
 * *real* owner-scoped services against an in-memory Prisma, so a route that
 * loses its guard, or a service that stops scoping a query, fails here.
 *
 * Deliberately **not** mirrored from `main.ts`:
 * - `helmet` — response headers, nothing to do with authorisation (Tier 7).
 * - `doubleCsrfProtection` — covered exhaustively by `src/common/csrf.spec.ts`.
 *   Including it would mean every non-GET case in the matrix had to fetch and
 *   echo a token first, which tests CSRF over and over and authorisation once.
 * - `ThrottlerGuard` — the matrix fires hundreds of requests in one run and
 *   would trip the 100/min baseline; the 429 behaviour is Tier 7.
 * Everything that decides *who may do what* is real.
 */

import {
  INestApplication,
  InjectionToken,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JwtModule, JwtService } from '@nestjs/jwt';
import cookieParser from 'cookie-parser';
import { createHash } from 'crypto';

import { AllExceptionsFilter } from '../common/all-exceptions.filter';
import { PrismaService } from '../prisma/prisma.service';
import { InMemoryPrisma } from './in-memory-prisma';
import { autoMock } from './auto-mock';
import { passThroughCacheProvider } from './cache-test-double';

import { AppController } from '../app.controller';
import { AuthController } from '../auth/auth.controller';
import { HealthController } from '../health/health.controller';
import { PrintingPointController } from '../location/printing-point/printing-point.controller';
import { VarsityController } from '../location/varsity/varsity.controller';
import { PaymentsController } from '../payments/payments.controller';
import { PrinterController } from '../printer/printer.controller';
import { FileProcessController } from '../printing/file-process/file-process.controller';
import { PrintController } from '../printing/print/print.controller';
import { PrintOrderController } from '../printing/print-order/print-order.controller';
import { PricingController } from '../printing/pricing/pricing.controller';
import { FeedbackController } from '../printing/feedback/feedback.controller';
import { PermissionController } from '../rbac/permission/permission.controller';
import { RoleController } from '../rbac/role/role.controller';
import { UserController } from '../user/user.controller';
import { DeviceController } from '../devices/device.controller';
import { ReleaseController } from '../devices/release.controller';
import { InstallerController } from '../installer/installer.controller';

import { FileProcessService } from '../printing/file-process/file-process.service';
import { PrintService } from '../printing/print/print.service';
import { PrintOrderService } from '../printing/print-order/print-order.service';
import { UserService } from '../user/user.service';
import { AuthService } from '../auth/auth.service';
import { PaymentsService } from '../payments/payments.service';
import { PermissionsCacheService } from '../rbac/permissions-cache.service';
import { DeviceIdentityService } from '../devices/device-identity.service';
import { ReleaseRegistryTokenGuard } from '../devices/release-registry-token.guard';
import { InstallerScriptService } from '../installer/installer-script.service';
import { InstallerFailureThrottleService } from '../installer/installer-failure-throttle.service';
import { INSTALLER_ROUTE_PATH } from '../installer/installer.constants';

export const TEST_JWT_SECRET = 'access-control-spec-secret-at-least-32-chars';

/** Stands in for the installer.sh CI publishes; the bytes are not the subject here. */
export const INSTALLER_FIXTURE = '#!/usr/bin/env bash\necho INSTALLED\n';

/**
 * `autoMock`, minus the built-in structural tokens.
 *
 * Nest resolves route-level pipes through the injector, and `ParseIntPipe`'s
 * `@Optional() options` parameter has no injection token of its own, so it
 * arrives here as `Object`. Auto-mocking it gives the pipe a stub
 * `exceptionFactory` that returns `undefined`; the pipe then `throw undefined`
 * and a request that should be a clean 400 (#29) becomes a 500. Returning
 * `undefined` here leaves the optional dependency genuinely absent, which is
 * what the real app does.
 */
const STRUCTURAL_TOKENS: unknown[] = [Object, String, Number, Boolean, Array];

const mockerForHarness = (token?: InjectionToken) =>
  STRUCTURAL_TOKENS.includes(token) ? undefined : autoMock(token);

/**
 * Every controller in the app. The completeness check in the spec enumerates
 * routes from this list, so a new controller that is not added here fails the
 * test rather than escaping the matrix unnoticed.
 */
export const ALL_CONTROLLERS = [
  AppController,
  AuthController,
  HealthController,
  PrintingPointController,
  VarsityController,
  PaymentsController,
  PrinterController,
  FileProcessController,
  PrintController,
  PrintOrderController,
  PricingController,
  FeedbackController,
  PermissionController,
  RoleController,
  UserController,
  DeviceController,
  ReleaseController,
  InstallerController,
];

export type Harness = {
  app: INestApplication;
  prisma: InMemoryPrisma;
  /** A signed `accessToken` cookie header for a user with these permissions. */
  userCookie(userId: number, permissions?: string[]): Promise<string>;
  /** A guest-session cookie header. */
  guestCookie(anonId: string): string;
};

export async function createAccessControlHarness(): Promise<Harness> {
  const prisma = new InMemoryPrisma();

  // AuthGuard/PublicAuthGuard now resolve permissions from
  // PermissionsCacheService rather than reading them off the token (see
  // PermissionsCacheService, auth.guard.ts). `userCookie` still hands out
  // permissions per call, so this map is the harness's stand-in for what a
  // real DB lookup would return, keyed by the same userId the token carries.
  const permissionsByUserId = new Map<number, string[]>();

  const moduleRef = await Test.createTestingModule({
    imports: [
      JwtModule.register({
        secret: TEST_JWT_SECRET,
        signOptions: { expiresIn: '15m' },
      }),
    ],
    controllers: ALL_CONTROLLERS,
    providers: [
      { provide: PrismaService, useValue: prisma },
      {
        provide: PermissionsCacheService,
        useValue: {
          getPermissions: async (userId: number) =>
            permissionsByUserId.get(userId) ?? [],
          invalidateAll: async () => {},
        },
      },
      // Pass-through, not auto-mocked, and the distinction is the difference
      // between this suite passing and failing incomprehensibly: `autoMock`
      // returns a bare jest.fn() per property, so `wrap()` would yield
      // `undefined` and every device and printer-order route would 500 with
      // nothing pointing at the cache. Transparent is also the correct
      // semantics here — the queries this suite asserts on have to run.
      passThroughCacheProvider,
      // The owner-scoped services are real: their `where` clauses are what
      // this suite is actually testing. Everything else (R2, aamarPay, BullMQ,
      // mail, the CRUD services with no tenancy of their own) is auto-mocked —
      // for those routes the guard decision is the whole assertion.
      FileProcessService,
      PrintService,
      PrintOrderService,
      UserService,
      // Real, for the same reason: it resolves a device to the printer the
      // caller authenticated as, and that resolution is the only thing keeping
      // `device_id` from being usable as an identity. Auto-mocking it would
      // make every device-route tenancy assertion vacuous.
      DeviceIdentityService,
      // Real because it *is* the authorization decision for release
      // registration. A mocked guard would return a truthy stub and wave
      // through the one route in the app that distributes executable code.
      ReleaseRegistryTokenGuard,
      // Real, for the same reason as ReleaseRegistryTokenGuard: the failed-key
      // budget is part of how the unauthenticated installer route defends
      // itself, and an auto-mocked `isBlocked` returning `undefined` would make
      // the throttle assertions vacuous.
      InstallerFailureThrottleService,
      // Stubbed: the bytes are R2's business, and this suite is about who may
      // reach the route. Returning a real Buffer keeps a successful download
      // distinguishable from a 500.
      {
        provide: InstallerScriptService,
        useValue: {
          get: async () => ({
            body: Buffer.from(INSTALLER_FIXTURE),
            sha256: createHash('sha256').update(INSTALLER_FIXTURE).digest('hex'),
          }),
        },
      },
      // `login`/`logout`/`refresh` take `@Res()` without `passthrough`, so the
      // handler itself is responsible for ending the response — an auto-mock
      // returning `undefined` would hang the request rather than fail it.
      {
        provide: AuthService,
        useValue: {
          login: (_e: string, _p: string, res: any) => res.json({ ok: true }),
          logout: (_req: any, res: any) => res.json({ ok: true }),
          refreshAccessToken: (_req: any, res: any) => res.json({ ok: true }),
          getCurrentUser: async () => ({ id: 1 }),
          changePassword: async () => ({ ok: true }),
          forgotPassword: async () => ({ ok: true }),
          resetPassword: async () => ({ ok: true }),
        },
      },
      // Same reason: the gateway callbacks end in `res.redirect(...)`, which
      // reads `result.success`/`result.message` off the service's answer.
      {
        provide: PaymentsService,
        useValue: {
          createPaymentSession: async () => ({
            gateway_page_url: 'https://gateway.invalid/x',
          }),
          validateAndFinalize: async () => ({
            success: false,
            message: 'not settled',
          }),
        },
      },
    ],
  })
    .useMocker(mockerForHarness)
    .compile();

  const app = moduleRef.createNestApplication();
  app.useGlobalFilters(new AllExceptionsFilter());
  app.setGlobalPrefix('api', { exclude: ['health', INSTALLER_ROUTE_PATH] });
  app.use(cookieParser());
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: false },
    }),
  );
  await app.init();

  const jwt = app.get(JwtService);

  return {
    app,
    prisma,
    async userCookie(userId: number, permissions: string[] = []) {
      permissionsByUserId.set(userId, permissions);
      // Roles are never inspected by RequirePermissionGuard (it reads
      // request.user.permissions, resolved above) — this suite tests
      // authorization outcomes, not role-name plumbing, so any non-empty
      // placeholder is fine here.
      const token = await jwt.signAsync({ id: userId, roles: ['TEST'] });
      return `accessToken=${token}`;
    },
    guestCookie(anonId: string) {
      return `anonId=${anonId}`;
    },
  };
}

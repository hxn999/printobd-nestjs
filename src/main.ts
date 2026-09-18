import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';

import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { json, urlencoded } from 'express';
import { ValidationPipe } from '@nestjs/common';
import { AppModule } from './app.module';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { doubleCsrfProtection } from './common/csrf';
import { AllExceptionsFilter } from './common/all-exceptions.filter';
import { API_PREFIX } from './common/api-prefix';
import { INSTALLER_ROUTE_PATH } from './installer/installer.constants';
import {
  DEVICE_LOG_BODY_LIMIT,
  DEVICE_LOG_PATH,
} from './devices/device-log.limits';

/**
 * Default request body ceiling. Deliberately small: every route that accepts a
 * body here takes a handful of scalar fields, and file uploads go through
 * multer (src/lib/multer.ts), not this parser.
 */
const DEFAULT_BODY_LIMIT = '100kb';

async function bootstrap() {
  // Nest's built-in parser is disabled so the device log route can have a
  // larger ceiling than everything else. Re-registered by hand below, in an
  // order that matters — see there.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bodyParser: false,
  });
  app.useGlobalFilters(new AllExceptionsFilter());

  // One hop: Traefik terminates TLS and proxies to this container
  // (docker/docker-compose.app.yml), so every request arrives from the same
  // docker-network address. Without this, `req.ip` is that address for
  // everybody and ThrottlerGuard keys its buckets on it — one shared
  // allowance for the entire fleet. `POST /auth/refresh` is throttled to
  // 20/min, so a handful of dashboards and print clients crossing the
  // access-token expiry together exhausted it and got 429s that look exactly
  // like a dead session. `1`, not `true`: with a fixed hop count Express
  // reads the client address from the right-hand end of X-Forwarded-For,
  // which is the part a caller cannot forge.
  app.set('trust proxy', 1);

  // #36: everything used to live at the root (`/user`, `/print`, ...) with no
  // path to evolve a breaking change. `/health` stays unprefixed since
  // container/LB health checks hit it by convention. The prefix is a shared
  // constant because csrf.ts has to match `req.path` against it — see
  // common/api-prefix.ts for what went wrong when it was a literal here.
  //
  // `installer.sh` is the second exclusion, for the same shape of reason: the
  // one-liner published to shop owners is
  // `curl -fsSL -H 'X-Install-Key: ...' https://api.printobd.com/installer.sh`,
  // with no `/api` in it, and it is printed in READMEs and pasted into terminals
  // we do not control. See installer/installer.controller.ts.
  app.setGlobalPrefix(API_PREFIX, {
    exclude: ['health', INSTALLER_ROUTE_PATH],
  });

  // Body parsing, replacing what `bodyParser: false` above turned off.
  //
  // The order is load-bearing. body-parser marks a request as parsed and every
  // later parser skips it, so the narrow high-limit parser has to be mounted
  // *before* the general one — reverse them and the 100kb ceiling wins on every
  // route, including this one.
  //
  // The device log route is the exception because the print client batches up
  // to 1 MB of spooled records per flush and treats a 413 as "halve the batch
  // and retry immediately" (internal/logspool/shipper.go). A 100kb ceiling here
  // would still work — the client would shrink to fit — but it would take four
  // round trips per flush on a link that is often mobile, and the 413 path
  // would be the normal case rather than the exceptional one.
  app.use(DEVICE_LOG_PATH, json({ limit: DEVICE_LOG_BODY_LIMIT }));
  app.use(json({ limit: DEFAULT_BODY_LIMIT }));
  // aamarPay posts its callbacks as a form, not JSON — payments break without
  // this (payments.controller.ts#paymentSuccess).
  app.use(urlencoded({ extended: true, limit: DEFAULT_BODY_LIMIT }));

  // Must precede GuestSessionMiddleware and every guard that reads an auth
  // cookie: they need `req.cookies` already populated.
  app.use(cookieParser());
  app.use(helmet());
  // CSRF (#15) — after cookieParser (needs req.cookies), before routes so
  // every non-GET request is checked. `GET /csrf-token` on AppController is
  // how the frontend obtains a token; see src/common/csrf.ts.
  app.use(doubleCsrfProtection);

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: false },
    }),
  );

  const allowedOrigins = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(',').map((origin) => origin.trim())
    : ['https://localhost:3000'];

  // #16: the allowlist used to apply only when NODE_ENV === 'production' —
  // every other environment (dev, and any deploy that forgot to set
  // NODE_ENV) accepted a credentialed cross-origin request from any page on
  // the internet. There is no environment where that should be true, so the
  // same check now runs everywhere; CORS_ORIGINS must be set correctly in
  // every .env (already true today — see .env.dev.example).
  app.enableCors({
    origin: (origin, callback) => {
      // No Origin header at all (server-to-server calls, curl, mobile apps,
      // same-origin requests) — not a browser-JS cross-origin read, so there
      // is nothing for this check to protect against.
      if (!origin) return callback(null, true);
      // `callback(null, false)` — not `callback(new Error(...))`. Both refuse
      // the origin identically (no `Access-Control-Allow-Origin` header, so the
      // browser blocks the read, which is the entire mechanism). The Error
      // form additionally propagated to the exception filter, so every
      // disallowed preflight was recorded and returned as a **500** — genuine
      // server faults then drown in CORS noise, and a probing origin gets to
      // report your API as erroring. CORS is a browser-enforced policy, not a
      // server-side authorization check; refusing quietly is the honest shape.
      callback(null, allowedOrigins.indexOf(origin) !== -1);
    },
    credentials: true,
  });

  if (process.env.NODE_ENV === 'development') {
    const config = new DocumentBuilder()
      .setTitle('Cats example')
      .setDescription('The cats API description')
      .setVersion('1.0')
      .addTag('cats')
      .build();
    const documentFactory = () => SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api', app, documentFactory);
  }

  // #35: without this, in-flight requests (and BullMQ workers running
  // in-process, e.g. payment-verification.processor.ts) are cut mid-request
  // on every deploy/restart instead of draining first.
  app.enableShutdownHooks();

  await app.listen(process.env.BACKEND_PORT ?? 3005);
}
bootstrap();

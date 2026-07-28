import { NestFactory } from '@nestjs/core';

import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { ValidationPipe } from '@nestjs/common';
import { AppModule } from './app.module';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { doubleCsrfProtection } from './common/csrf';
import { AllExceptionsFilter } from './common/all-exceptions.filter';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.useGlobalFilters(new AllExceptionsFilter());

  // #36: everything used to live at the root (`/user`, `/print`, ...) with no
  // path to evolve a breaking change. `/health` stays unprefixed since
  // container/LB health checks hit it by convention.
  app.setGlobalPrefix('api', { exclude: ['health'] });

  // Must be the first middleware: GuestSessionMiddleware (and every guard that
  // reads an auth cookie) needs `req.cookies` already populated.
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
      if (allowedOrigins.indexOf(origin) !== -1) {
        callback(null, true);
      } else {
        callback(new Error('Not allowed by CORS'));
      }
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

/**
 * Fail-fast env validation.
 *
 * Wired into `ConfigModule.forRoot({ validate })`, so a container started with
 * a missing or malformed key dies at boot instead of serving traffic that
 * 500s on the first password reset or payment callback. The deploy pipeline
 * relies on this: a bad `.env` on the host fails the health check and triggers
 * an automatic rollback, rather than silently degrading the environment.
 */

export const REQUIRED = [
  'NODE_ENV',
  'DATABASE_URL',
  'CORS_ORIGINS',
  'JWT_SECRET',
  'JWT_EXPIRATION_TIME',
  'CSRF_SECRET',
  'REDIS_HOST',
  'REDIS_PORT',
  'R2_ENDPOINT',
  'R2_BUCKET',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_PUBLIC_URL',
  'AAMARPAY_STORE_ID',
  'AAMARPAY_SIGNATURE_KEY',
  'AAMARPAY_BASE_URL',
  'AAMARPAY_SEARCH_URL',
  // SMTP_* dropped from REQUIRED — mail module is disconnected (see
  // src/auth/auth.module.ts), so the app must boot without these set.
  'FRONTEND_URL',
  'BACKEND_URL',
] as const;

/** Keys that are optional but must parse as a number when present. */
export const OPTIONAL_NUMERIC = [
  'BACKEND_PORT',
  'MAX_UPLOAD_MB',
  // #37: worker-side DoS caps. A 25 MB PDF can hold tens of thousands of
  // pages; these bound the rasterization work and per-job wall clock the
  // worker will spend on any single file.
  'WORKER_MAX_PDF_PAGES',
  'WORKER_JOB_TIMEOUT_MS',
  // #37: per-owner upload quota, independent of the per-IP throttle (#13) —
  // a single account/anonId can still queue unlimited jobs from many IPs.
  'UPLOAD_QUOTA_PER_DAY',
] as const;

/**
 * Optional, non-numeric keys. `COOKIE_DOMAIN`/`REDIS_PASSWORD` are
 * conditionally required in production (checked below) but never required
 * outside it; the `SMTP_*` block is read by `MailModule`, which is currently
 * disconnected (#44) — kept here, not in `REQUIRED`, so an env file can carry
 * them without the app depending on them being set.
 */
export const OPTIONAL_OTHER = [
  'COOKIE_DOMAIN',
  'REDIS_PASSWORD',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_USER',
  'SMTP_PASS',
  'SMTP_FROM',
] as const;

const NUMERIC = ['REDIS_PORT'] as const;

const URL_LIKE = [
  'DATABASE_URL',
  'R2_ENDPOINT',
  'R2_PUBLIC_URL',
  'AAMARPAY_BASE_URL',
  'AAMARPAY_SEARCH_URL',
  'FRONTEND_URL',
  'BACKEND_URL',
] as const;

/**
 * A signing key shorter than this is brute-forceable offline: anyone holding
 * one issued token (or one CSRF cookie) can grind for the secret and then
 * mint their own. Shared between JWT_SECRET and CSRF_SECRET.
 */
const MIN_SIGNING_SECRET_LENGTH = 32;

/**
 * Values that must never sign a token. The first is the fallback that used to
 * live in `auth.module.ts` and is therefore in this repo's git history — it is
 * a published secret, not a placeholder.
 */
const BANNED_JWT_SECRETS = new Set([
  'your-default-jwt-secret-key-change-this-in-production',
  'secret',
  'changeme',
  'change_me',
]);

export function validateEnv(config: Record<string, unknown>) {
  const errors: string[] = [];

  for (const key of REQUIRED) {
    const value = config[key];
    if (value === undefined || value === null || String(value).trim() === '') {
      errors.push(`${key} is required but missing or empty`);
    }
  }

  for (const key of [...NUMERIC, ...OPTIONAL_NUMERIC]) {
    const value = config[key];
    if (value !== undefined && String(value).trim() !== '') {
      if (!Number.isFinite(Number(value))) {
        errors.push(`${key} must be a number, got "${String(value)}"`);
      }
    }
  }

  for (const key of URL_LIKE) {
    const value = config[key];
    if (value === undefined || String(value).trim() === '') continue;
    try {
      new URL(String(value));
    } catch {
      errors.push(`${key} must be a valid URL, got "${String(value)}"`);
    }
  }

  const jwtSecret = String(config.JWT_SECRET ?? '').trim();
  if (jwtSecret) {
    if (jwtSecret.length < MIN_SIGNING_SECRET_LENGTH) {
      errors.push(
        `JWT_SECRET must be at least ${MIN_SIGNING_SECRET_LENGTH} characters, got ${jwtSecret.length}`,
      );
    }
    if (BANNED_JWT_SECRETS.has(jwtSecret.toLowerCase())) {
      errors.push(
        'JWT_SECRET is a well-known default value and must be replaced',
      );
    }
  }

  const csrfSecret = String(config.CSRF_SECRET ?? '').trim();
  if (csrfSecret) {
    if (csrfSecret.length < MIN_SIGNING_SECRET_LENGTH) {
      errors.push(
        `CSRF_SECRET must be at least ${MIN_SIGNING_SECRET_LENGTH} characters, got ${csrfSecret.length}`,
      );
    }
    if (csrfSecret === jwtSecret) {
      // The HMAC key for the CSRF cookie and the JWT signing key protect
      // different things; sharing one means a leak of either compromises
      // both, for no benefit over generating two.
      errors.push('CSRF_SECRET must not be the same value as JWT_SECRET');
    }
  }

  const nodeEnv = String(config.NODE_ENV ?? '');
  if (nodeEnv && !['development', 'test', 'production'].includes(nodeEnv)) {
    errors.push(
      `NODE_ENV must be one of development|test|production, got "${nodeEnv}"`,
    );
  }
  const isProd = nodeEnv === 'production';

  // Auth and guest-session cookies only set `domain` in production (#27); a
  // production boot with none configured would mint cookies the deployed
  // host's actual domain never accepts.
  if (isProd && !String(config.COOKIE_DOMAIN ?? '').trim()) {
    errors.push('COOKIE_DOMAIN is required when NODE_ENV=production');
  }

  // #32: Redis has no auth by default. In prod it's reachable from every
  // container on the compose network, so an unauthenticated instance there
  // lets anything on that network read/inject BullMQ jobs.
  if (isProd && !String(config.REDIS_PASSWORD ?? '').trim()) {
    errors.push('REDIS_PASSWORD is required when NODE_ENV=production');
  }

  // #45: a copy-pasted sandbox .env is otherwise a silent way to run
  // production against aamarpay's test gateway — orders look paid, no money
  // moves. Sandbox-shaped values are fine in dev/test but must never reach prod.
  const aamarpayStoreId = String(config.AAMARPAY_STORE_ID ?? '');
  const aamarpayBaseUrl = String(config.AAMARPAY_BASE_URL ?? '');
  if (isProd && aamarpayStoreId.trim().toLowerCase() === 'aamarpaytest') {
    errors.push('AAMARPAY_STORE_ID must not be the sandbox value in production');
  }
  if (isProd && /(^|\/\/)sandbox\.aamarpay\.com/i.test(aamarpayBaseUrl)) {
    errors.push('AAMARPAY_BASE_URL must not point at the sandbox host in production');
  }

  // #46: CORS_ORIGINS entries must be real, https origins in production —
  // http here would mean the auth/guest-session cookies get sent over a
  // connection anyone on the network can read.
  const corsOrigins = String(config.CORS_ORIGINS ?? '');
  if (corsOrigins.trim()) {
    for (const origin of corsOrigins.split(',').map((o) => o.trim())) {
      if (!origin) continue;
      let parsed: URL;
      try {
        parsed = new URL(origin);
      } catch {
        errors.push(`CORS_ORIGINS contains an invalid origin: "${origin}"`);
        continue;
      }
      if (isProd && parsed.protocol !== 'https:') {
        errors.push(
          `CORS_ORIGINS entry "${origin}" must use https in production`,
        );
      }
    }
  }

  // #46: JwtService's `expiresIn` accepts this shorthand; anything else is
  // either a typo or a bare number of milliseconds masquerading as seconds.
  const jwtExpiration = String(config.JWT_EXPIRATION_TIME ?? '');
  if (jwtExpiration && !/^\d+[smhd]$/.test(jwtExpiration)) {
    errors.push(
      `JWT_EXPIRATION_TIME must match /^\\d+[smhd]$/ (e.g. "15m"), got "${jwtExpiration}"`,
    );
  }

  // #46: Neon (and most managed Postgres) reject plaintext connections
  // outright, but a self-hosted target would silently accept one — require
  // it explicitly in prod rather than depending on the server to refuse.
  const databaseUrl = String(config.DATABASE_URL ?? '');
  if (isProd && databaseUrl.trim() && !/sslmode=require/i.test(databaseUrl)) {
    errors.push('DATABASE_URL must set sslmode=require in production');
  }

  if (errors.length) {
    throw new Error(
      `Invalid environment configuration:\n  - ${errors.join('\n  - ')}\n` +
        `See .env.dev.example / .env.prod.example for the full key list.`,
    );
  }

  return config;
}

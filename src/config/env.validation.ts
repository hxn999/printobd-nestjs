/**
 * Fail-fast env validation.
 *
 * Wired into `ConfigModule.forRoot({ validate })`, so a container started with
 * a missing or malformed key dies at boot instead of serving traffic that
 * 500s on the first password reset or payment callback. The deploy pipeline
 * relies on this: a bad `.env` on the host fails the health check and triggers
 * an automatic rollback, rather than silently degrading the environment.
 */

const REQUIRED = [
  'NODE_ENV',
  'DATABASE_URL',
  'CORS_ORIGINS',
  'JWT_SECRET',
  'JWT_EXPIRATION_TIME',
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
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_USER',
  'SMTP_PASS',
  'SMTP_FROM',
  'FRONTEND_URL',
  'BACKEND_URL',
] as const;

/** Keys that are optional but must parse as a number when present. */
const OPTIONAL_NUMERIC = ['BACKEND_PORT'] as const;

const NUMERIC = ['REDIS_PORT', 'SMTP_PORT'] as const;

const URL_LIKE = [
  'DATABASE_URL',
  'R2_ENDPOINT',
  'R2_PUBLIC_URL',
  'AAMARPAY_BASE_URL',
  'AAMARPAY_SEARCH_URL',
  'FRONTEND_URL',
  'BACKEND_URL',
] as const;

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

  const nodeEnv = String(config.NODE_ENV ?? '');
  if (nodeEnv && !['development', 'test', 'production'].includes(nodeEnv)) {
    errors.push(
      `NODE_ENV must be one of development|test|production, got "${nodeEnv}"`,
    );
  }

  if (errors.length) {
    throw new Error(
      `Invalid environment configuration:\n  - ${errors.join('\n  - ')}\n` +
        `See .env.dev.example / .env.prod.example for the full key list.`,
    );
  }

  return config;
}

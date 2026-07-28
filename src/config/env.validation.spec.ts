import * as fs from 'fs';
import * as path from 'path';
import { validateEnv, REQUIRED, OPTIONAL_NUMERIC, OPTIONAL_OTHER } from './env.validation';

// A minimal environment that validates cleanly, so each test can change one
// key and attribute the failure to that key.
const validEnv = (): Record<string, unknown> => ({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_SECRET: 'a'.repeat(48),
  JWT_EXPIRATION_TIME: '1h',
  CSRF_SECRET: 'b'.repeat(48),
  REDIS_HOST: 'localhost',
  REDIS_PORT: '6379',
  R2_ENDPOINT: 'https://example.r2.cloudflarestorage.com',
  R2_BUCKET: 'bucket',
  R2_ACCESS_KEY_ID: 'key',
  R2_SECRET_ACCESS_KEY: 'secret',
  R2_PUBLIC_URL: 'https://cdn.example.com',
  AAMARPAY_STORE_ID: 'store',
  AAMARPAY_SIGNATURE_KEY: 'sig',
  AAMARPAY_BASE_URL: 'https://secure.aamarpay.com',
  AAMARPAY_SEARCH_URL: 'https://secure.aamarpay.com/api/v1/trxcheck/request.php',
  FRONTEND_URL: 'https://printobd.com',
  BACKEND_URL: 'https://api.printobd.com',
});

describe('validateEnv', () => {
  it('accepts a complete configuration', () => {
    expect(() => validateEnv(validEnv())).not.toThrow();
  });

  describe('JWT_SECRET', () => {
    it('rejects a missing secret rather than letting the app boot', () => {
      const env = validEnv();
      delete env.JWT_SECRET;

      expect(() => validateEnv(env)).toThrow(/JWT_SECRET is required/);
    });

    it('rejects a secret shorter than 32 characters', () => {
      expect(() =>
        validateEnv({ ...validEnv(), JWT_SECRET: 'a'.repeat(31) }),
      ).toThrow(/JWT_SECRET must be at least 32 characters, got 31/);
    });

    it('accepts exactly 32 characters (the boundary)', () => {
      expect(() =>
        validateEnv({ ...validEnv(), JWT_SECRET: 'a'.repeat(32) }),
      ).not.toThrow();
    });

    // This value shipped as a `||` fallback in auth.module.ts, so it is in
    // this repo's git history — a published secret, not a placeholder.
    it('rejects the fallback secret that used to live in auth.module.ts', () => {
      expect(() =>
        validateEnv({
          ...validEnv(),
          JWT_SECRET: 'your-default-jwt-secret-key-change-this-in-production',
        }),
      ).toThrow(/well-known default value/);
    });

    it('rejects a well-known default regardless of case', () => {
      expect(() =>
        validateEnv({
          ...validEnv(),
          JWT_SECRET: 'YOUR-DEFAULT-JWT-SECRET-KEY-CHANGE-THIS-IN-PRODUCTION',
        }),
      ).toThrow(/well-known default value/);
    });

    it('rejects a whitespace-padded short secret', () => {
      expect(() =>
        validateEnv({ ...validEnv(), JWT_SECRET: `  ${'a'.repeat(20)}  ` }),
      ).toThrow(/JWT_SECRET must be at least 32 characters/);
    });
  });

  describe('CSRF_SECRET', () => {
    it('rejects a missing secret rather than letting the app boot', () => {
      const env = validEnv();
      delete env.CSRF_SECRET;

      expect(() => validateEnv(env)).toThrow(/CSRF_SECRET is required/);
    });

    it('rejects a secret shorter than 32 characters', () => {
      expect(() =>
        validateEnv({ ...validEnv(), CSRF_SECRET: 'a'.repeat(31) }),
      ).toThrow(/CSRF_SECRET must be at least 32 characters, got 31/);
    });

    it('accepts exactly 32 characters (the boundary)', () => {
      expect(() =>
        validateEnv({ ...validEnv(), CSRF_SECRET: 'a'.repeat(32) }),
      ).not.toThrow();
    });

    it('rejects reusing JWT_SECRET as CSRF_SECRET', () => {
      const jwtSecret = 'a'.repeat(48);
      expect(() =>
        validateEnv({
          ...validEnv(),
          JWT_SECRET: jwtSecret,
          CSRF_SECRET: jwtSecret,
        }),
      ).toThrow(/CSRF_SECRET must not be the same value as JWT_SECRET/);
    });
  });

  it('reports every problem in one throw', () => {
    const env = validEnv();
    env.JWT_SECRET = 'short';
    delete env.DATABASE_URL;

    expect(() => validateEnv(env)).toThrow(/DATABASE_URL[\s\S]*JWT_SECRET/);
  });

  // A copy-pasted sandbox .env is otherwise a silent way to run production
  // against aamarpay's test gateway: orders look paid, no money moves (#45).
  describe('production-only checks', () => {
    const prodEnv = (): Record<string, unknown> => ({
      ...validEnv(),
      NODE_ENV: 'production',
      COOKIE_DOMAIN: '.printobd.com',
      REDIS_PASSWORD: 'a'.repeat(24),
      DATABASE_URL: 'postgresql://user:pass@host:5432/db?sslmode=require',
      CORS_ORIGINS: 'https://printobd.com',
    });

    it('accepts a complete production configuration', () => {
      expect(() => validateEnv(prodEnv())).not.toThrow();
    });

    it('rejects the sandbox AAMARPAY_STORE_ID in production', () => {
      expect(() =>
        validateEnv({ ...prodEnv(), AAMARPAY_STORE_ID: 'aamarpaytest' }),
      ).toThrow(/AAMARPAY_STORE_ID must not be the sandbox value/);
    });

    it('accepts the sandbox AAMARPAY_STORE_ID outside production', () => {
      expect(() =>
        validateEnv({ ...validEnv(), AAMARPAY_STORE_ID: 'aamarpaytest' }),
      ).not.toThrow();
    });

    it('rejects the sandbox AAMARPAY_BASE_URL in production', () => {
      expect(() =>
        validateEnv({
          ...prodEnv(),
          AAMARPAY_BASE_URL: 'https://sandbox.aamarpay.com',
        }),
      ).toThrow(/AAMARPAY_BASE_URL must not point at the sandbox host/);
    });

    it('rejects a non-https CORS origin in production', () => {
      expect(() =>
        validateEnv({ ...prodEnv(), CORS_ORIGINS: 'http://printobd.com' }),
      ).toThrow(/CORS_ORIGINS entry "http:\/\/printobd.com" must use https/);
    });

    it('accepts a non-https CORS origin outside production', () => {
      expect(() =>
        validateEnv({ ...validEnv(), CORS_ORIGINS: 'http://localhost:3000' }),
      ).not.toThrow();
    });

    it('rejects an unparsable CORS origin in every environment', () => {
      expect(() =>
        validateEnv({ ...validEnv(), CORS_ORIGINS: 'not a url' }),
      ).toThrow(/CORS_ORIGINS contains an invalid origin/);
    });

    it('checks every comma-separated CORS origin, not just the first', () => {
      expect(() =>
        validateEnv({
          ...prodEnv(),
          CORS_ORIGINS: 'https://printobd.com,http://printobd.com',
        }),
      ).toThrow(/CORS_ORIGINS entry "http:\/\/printobd.com" must use https/);
    });

    it('rejects DATABASE_URL without sslmode=require in production', () => {
      expect(() =>
        validateEnv({
          ...prodEnv(),
          DATABASE_URL: 'postgresql://user:pass@host:5432/db',
        }),
      ).toThrow(/DATABASE_URL must set sslmode=require/);
    });

    it('does not require sslmode=require outside production', () => {
      expect(() =>
        validateEnv({
          ...validEnv(),
          DATABASE_URL: 'postgresql://user:pass@host:5432/db',
        }),
      ).not.toThrow();
    });
  });

  describe('JWT_EXPIRATION_TIME', () => {
    it.each(['15m', '1h', '30s', '7d'])('accepts "%s"', (value) => {
      expect(() =>
        validateEnv({ ...validEnv(), JWT_EXPIRATION_TIME: value }),
      ).not.toThrow();
    });

    it.each(['15', '15min', '1.5h', 'm15', ''])(
      'rejects "%s"',
      (value) => {
        const env = validEnv();
        if (value === '') {
          delete env.JWT_EXPIRATION_TIME;
        } else {
          env.JWT_EXPIRATION_TIME = value;
        }
        expect(() => validateEnv(env)).toThrow(
          value === ''
            ? /JWT_EXPIRATION_TIME is required/
            : /JWT_EXPIRATION_TIME must match/,
        );
      },
    );
  });

  // #47: adding an env var and forgetting one of the example files is a
  // deploy-time surprise instead of a code-review comment.
  describe('.env example files', () => {
    const knownKeys = new Set<string>([
      ...REQUIRED,
      ...OPTIONAL_NUMERIC,
      ...OPTIONAL_OTHER,
    ]);

    const readKeys = (relativePath: string): string[] => {
      const contents = fs.readFileSync(
        path.resolve(__dirname, relativePath),
        'utf8',
      );
      return contents
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'))
        .map((line) => line.split('=')[0].trim());
    };

    it.each(['../../.env.dev.example', '../../.env.prod.example'])(
      'covers exactly REQUIRED ∪ OPTIONAL (%s)',
      (file) => {
        const keys = readKeys(file);

        const unknown = keys.filter((k) => !knownKeys.has(k));
        expect(unknown).toEqual([]);

        const missing = [...knownKeys].filter((k) => !keys.includes(k));
        expect(missing).toEqual([]);
      },
    );
  });

  // #48: .env.test is committed on purpose — a unit test is what keeps a
  // real credential from ever landing in it by accident.
  describe('.env.test', () => {
    const SECRET_KEY_PATTERN = /SECRET|PASSWORD|PASS|SIGNATURE|KEY/i;
    const SAFE_VALUE_PATTERN = /test|invalid|fake|dummy|not.?used/i;

    const readEnvFile = (relativePath: string): Record<string, string> => {
      const contents = fs.readFileSync(
        path.resolve(__dirname, relativePath),
        'utf8',
      );
      const out: Record<string, string> = {};
      for (const line of contents.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const idx = trimmed.indexOf('=');
        if (idx === -1) continue;
        out[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
      }
      return out;
    };

    it('has no secret-shaped value that fails to identify itself as fake', () => {
      const env = readEnvFile('../../.env.test');

      const suspicious = Object.entries(env)
        .filter(([key, value]) => SECRET_KEY_PATTERN.test(key) && value)
        .filter(([, value]) => !SAFE_VALUE_PATTERN.test(value));

      expect(suspicious).toEqual([]);
    });

    it('points DATABASE_URL at the throwaway compose credentials only', () => {
      const env = readEnvFile('../../.env.test');
      expect(env.DATABASE_URL).toMatch(/printobd:printobd@/);
    });
  });
});

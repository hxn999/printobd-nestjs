import * as fs from 'fs';
import * as path from 'path';
import {
  validateEnv,
  REQUIRED,
  OPTIONAL_NUMERIC,
  OPTIONAL_OTHER,
  URL_LIKE,
} from './env.validation';

/**
 * The individual problems out of one throw. `validateEnv` reports everything
 * it found in a single message, so asserting on the *list* is what lets a
 * per-key test say "this key and nothing else was blamed" — a check that a
 * `toThrow(/KEY/)` cannot make, since a message naming five keys matches too.
 */
const problemsIn = (env: Record<string, unknown>): string[] => {
  try {
    validateEnv(env);
  } catch (err) {
    return String((err as Error).message)
      .split('\n')
      .filter((line) => line.startsWith('  - '))
      .map((line) => line.slice(4));
  }
  return [];
};

/** Parse a committed `.env`-shaped file into the shape `validateEnv` takes. */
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
  RELEASE_REGISTRY_TOKEN: 'c'.repeat(48),
  PRINTO_INSTALL_KEY: 'd'.repeat(48),
});

describe('validateEnv', () => {
  it('accepts a complete configuration', () => {
    expect(() => validateEnv(validEnv())).not.toThrow();
  });

  // Every required key, one at a time. A key added to REQUIRED but never
  // actually checked — or checked under a different name than it is read by —
  // fails here without anyone remembering to write a case for it.
  describe('required keys', () => {
    it.each([...REQUIRED])('rejects a missing %s, naming it', (key) => {
      const env = validEnv();
      delete env[key];

      const problems = problemsIn(env);

      expect(problems.length).toBeGreaterThan(0);
      // Nothing else is blamed: the message points at the key to fix.
      expect(problems.every((p) => p.includes(key))).toBe(true);
      expect(problems).toContain(`${key} is required but missing or empty`);
    });

    // Docker Compose passes an unset host variable through as an empty
    // string rather than omitting it, so "" is the shape a missing key
    // actually arrives in on the EC2 host — `if (!value)` would be the
    // obvious check, and the one that treats " " as configured.
    it.each([...REQUIRED])('rejects an empty %s', (key) => {
      const problems = problemsIn({ ...validEnv(), [key]: '' });

      expect(problems).toContain(`${key} is required but missing or empty`);
      expect(problems.every((p) => p.includes(key))).toBe(true);
    });

    it.each([...REQUIRED])('rejects a whitespace-only %s', (key) => {
      const problems = problemsIn({ ...validEnv(), [key]: '   ' });

      expect(problems).toContain(`${key} is required but missing or empty`);
      expect(problems.every((p) => p.includes(key))).toBe(true);
    });

    it('rejects null the same way as undefined', () => {
      expect(() =>
        validateEnv({ ...validEnv(), REDIS_HOST: null }),
      ).toThrow(/REDIS_HOST is required/);
    });
  });

  describe('numeric keys', () => {
    it.each(['abc', '6379abc', 'localhost:6379', '1e999', 'null'])(
      'rejects REDIS_PORT="%s"',
      (value) => {
        expect(() =>
          validateEnv({ ...validEnv(), REDIS_PORT: value }),
        ).toThrow(/REDIS_PORT must be a number/);
      },
    );

    // Number-but-not-a-port. Unlike the OPTIONAL_NUMERIC keys there is no
    // default to fall back on, so this is a boot failure worth naming rather
    // than an ECONNREFUSED on the first queued job.
    it.each(['0', '-1', '65536', '6379.5'])(
      'rejects REDIS_PORT="%s" as out of range',
      (value) => {
        expect(() =>
          validateEnv({ ...validEnv(), REDIS_PORT: value }),
        ).toThrow(/REDIS_PORT must be an integer between 1 and 65535/);
      },
    );

    it.each(['1', '6379', '65535'])('accepts REDIS_PORT="%s"', (value) => {
      expect(() =>
        validateEnv({ ...validEnv(), REDIS_PORT: value }),
      ).not.toThrow();
    });

    it('accepts a numeric REDIS_PORT given as a number, not a string', () => {
      expect(() =>
        validateEnv({ ...validEnv(), REDIS_PORT: 6379 }),
      ).not.toThrow();
    });

    it.each([...OPTIONAL_NUMERIC])('rejects a non-numeric %s', (key) => {
      const problems = problemsIn({ ...validEnv(), [key]: 'lots' });

      expect(problems).toContain(`${key} must be a number, got "lots"`);
    });

    it.each([...OPTIONAL_NUMERIC])('accepts %s being absent', (key) => {
      const env = validEnv();
      delete env[key];

      expect(() => validateEnv(env)).not.toThrow();
    });

    // Optional and empty is how compose passes "not set" (see above), and it
    // must stay distinct from "set to something unparsable": the consumers
    // (src/lib/multer.ts, processor.ts) fall back to their own defaults.
    it.each([...OPTIONAL_NUMERIC])('accepts an empty %s as unset', (key) => {
      expect(() =>
        validateEnv({ ...validEnv(), [key]: '' }),
      ).not.toThrow();
    });
  });

  describe('URL-shaped keys', () => {
    const urlKeys = Object.keys(URL_LIKE);

    it.each(urlKeys)('rejects a malformed %s', (key) => {
      const problems = problemsIn({ ...validEnv(), [key]: 'not a url' });

      expect(problems).toContain(`${key} must be a valid URL, got "not a url"`);
    });

    // `new URL('localhost:5432')` does not throw — it parses as scheme
    // `localhost:` with no host — so a paste that dropped the `postgresql://`
    // prefix used to validate cleanly and fail at first connect instead.
    it.each(urlKeys)('rejects a scheme-less %s', (key) => {
      const problems = problemsIn({ ...validEnv(), [key]: 'localhost:5432' });

      expect(problems.some((p) => p.startsWith(`${key} must use `))).toBe(true);
    });

    it('rejects an http DATABASE_URL', () => {
      expect(() =>
        validateEnv({ ...validEnv(), DATABASE_URL: 'http://host:5432/db' }),
      ).toThrow(/DATABASE_URL must use one of postgresql:\/postgres:/);
    });

    it('accepts either postgres scheme spelling', () => {
      for (const url of [
        'postgresql://u:p@h:5432/db',
        'postgres://u:p@h:5432/db',
      ]) {
        expect(() =>
          validateEnv({ ...validEnv(), DATABASE_URL: url }),
        ).not.toThrow();
      }
    });

    it('rejects a postgres scheme on an https-shaped key', () => {
      expect(() =>
        validateEnv({
          ...validEnv(),
          R2_ENDPOINT: 'postgresql://u:p@h:5432/db',
        }),
      ).toThrow(/R2_ENDPOINT must use one of https:\/http:/);
    });
  });

  describe('NODE_ENV', () => {
    it.each(['development', 'test', 'production'])(
      'accepts "%s"',
      (value) => {
        // production carries its own required keys; supply them so this
        // asserts the enum and nothing else.
        expect(() =>
          validateEnv({
            ...validEnv(),
            NODE_ENV: value,
            COOKIE_DOMAIN: '.printobd.com',
            REDIS_PASSWORD: 'a'.repeat(24),
            DATABASE_URL: 'postgresql://u:p@h:5432/db?sslmode=require',
            CORS_ORIGINS: 'https://printobd.com',
          }),
        ).not.toThrow();
      },
    );

    // "prod" and "Production" are the two that matter: both read as
    // not-production, so every production-only check below silently stops
    // applying — an open CORS policy and a sandbox gateway on a live host.
    it.each(['staging', 'prod', 'Production', 'PRODUCTION', 'dev'])(
      'rejects "%s"',
      (value) => {
        expect(() =>
          validateEnv({ ...validEnv(), NODE_ENV: value }),
        ).toThrow(/NODE_ENV must be one of development\|test\|production/);
      },
    );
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

  /**
   * The write credential for the fleet's software distribution channel, so it
   * gets the same floor as the signing keys. A short one is guessable by
   * anyone willing to send a few million requests, and the prize is the ability
   * to register code that machines will later be told to run.
   */
  describe('RELEASE_REGISTRY_TOKEN', () => {
    it('rejects a missing token rather than letting the app boot', () => {
      const env = validEnv();
      delete env.RELEASE_REGISTRY_TOKEN;

      expect(() => validateEnv(env)).toThrow(
        /RELEASE_REGISTRY_TOKEN is required/,
      );
    });

    it('rejects a token shorter than 32 characters', () => {
      expect(() =>
        validateEnv({
          ...validEnv(),
          RELEASE_REGISTRY_TOKEN: 'a'.repeat(31),
        }),
      ).toThrow(/RELEASE_REGISTRY_TOKEN must be at least 32 characters, got 31/);
    });

    it('accepts exactly 32 characters (the boundary)', () => {
      expect(() =>
        validateEnv({
          ...validEnv(),
          RELEASE_REGISTRY_TOKEN: 'a'.repeat(32),
        }),
      ).not.toThrow();
    });
  });

  /**
   * The installer download key. Required for a stronger reason than the token
   * above: this one guards a route that is otherwise entirely unauthenticated,
   * so an unset value would not fail loudly at some later moment — it would
   * quietly serve the installer to anyone who found the URL. Refusing to boot
   * is the only state where that cannot happen.
   */
  describe('PRINTO_INSTALL_KEY', () => {
    it('rejects a missing key rather than letting the app boot', () => {
      const env = validEnv();
      delete env.PRINTO_INSTALL_KEY;

      expect(() => validateEnv(env)).toThrow(/PRINTO_INSTALL_KEY is required/);
    });

    it('rejects a key shorter than 32 characters', () => {
      expect(() =>
        validateEnv({ ...validEnv(), PRINTO_INSTALL_KEY: 'a'.repeat(31) }),
      ).toThrow(/PRINTO_INSTALL_KEY must be at least 32 characters, got 31/);
    });

    it('accepts exactly 32 characters (the boundary)', () => {
      expect(() =>
        validateEnv({ ...validEnv(), PRINTO_INSTALL_KEY: 'a'.repeat(32) }),
      ).not.toThrow();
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

    // #27: the auth and guest-session cookies only set `domain` in
    // production. With none configured the app boots and mints cookies the
    // deployed host never accepts — every login appears to succeed and no
    // session establishes.
    it.each([undefined, '', '   '])(
      'requires COOKIE_DOMAIN in production (%p)',
      (value) => {
        const env = prodEnv();
        if (value === undefined) delete env.COOKIE_DOMAIN;
        else env.COOKIE_DOMAIN = value;

        expect(() => validateEnv(env)).toThrow(
          /COOKIE_DOMAIN is required when NODE_ENV=production/,
        );
      },
    );

    // #32: Redis is reachable from every container on the compose network,
    // so an unauthenticated instance there lets anything on that network
    // read and inject BullMQ jobs.
    it.each([undefined, '', '   '])(
      'requires REDIS_PASSWORD in production (%p)',
      (value) => {
        const env = prodEnv();
        if (value === undefined) delete env.REDIS_PASSWORD;
        else env.REDIS_PASSWORD = value;

        expect(() => validateEnv(env)).toThrow(
          /REDIS_PASSWORD is required when NODE_ENV=production/,
        );
      },
    );

    it.each(['COOKIE_DOMAIN', 'REDIS_PASSWORD'])(
      'does not require %s outside production',
      (key) => {
        const env = validEnv();
        delete env[key];

        expect(() => validateEnv(env)).not.toThrow();
      },
    );

    // Each of these carries a credential on the wire — the R2 signature, the
    // aamarpay signature key, the DB password — so plaintext in production
    // hands it to anything on the path.
    it.each(Object.keys(URL_LIKE).filter((k) => k !== 'DATABASE_URL'))(
      'rejects an http %s in production',
      (key) => {
        expect(() =>
          validateEnv({ ...prodEnv(), [key]: 'http://example.com' }),
        ).toThrow(new RegExp(`${key} must use https in production`));
      },
    );

    it('accepts an http BACKEND_URL outside production', () => {
      expect(() =>
        validateEnv({ ...validEnv(), BACKEND_URL: 'http://localhost:3005' }),
      ).not.toThrow();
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

    // The container test (deploy.ps1 stage 4) boots the real images with this
    // file. If it stops validating, that stage fails after the images are
    // built, with a crash loop to read rather than a named key.
    it('satisfies validateEnv as committed', () => {
      expect(() => validateEnv(readEnvFile('../../.env.test'))).not.toThrow();
    });
  });

  // The examples ship with credentials blank on purpose, so they cannot be
  // validated verbatim. Filling only the empty values is what isolates the
  // part a reviewer cannot eyeball: that the *shape* of every non-secret
  // value in them — schemes, secret lengths, sslmode, https CORS, a
  // non-sandbox gateway under NODE_ENV=production — is one a real host would
  // boot with.
  describe('.env example files are valid once filled in', () => {
    it.each(['../../.env.dev.example', '../../.env.prod.example'])(
      '%s',
      (file) => {
        const env = readEnvFile(file);
        const blanks: string[] = [];
        for (const [key, value] of Object.entries(env)) {
          if (value === '') {
            blanks.push(key);
            env[key] = 'filled-in-placeholder-value';
          }
        }
        // Guard the guard: if nothing was blank, the fill is doing nothing
        // and the assertion below silently became a verbatim check.
        expect(blanks.length).toBeGreaterThan(0);

        expect(() => validateEnv(env)).not.toThrow();
      },
    );
  });
});

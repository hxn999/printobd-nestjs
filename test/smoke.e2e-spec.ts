/**
 * Black-box smoke test against a *running container*, not an in-process Nest
 * app. `deploy/deploy.ps1` stage 4 brings up docker/docker-compose.test.yml (the freshly
 * built images + throwaway Postgres and Redis) and points E2E_BASE_URL at it,
 * so this exercises the real image: its entrypoint, its baked dist/, its
 * env validation and its Prisma client.
 *
 *   npm run test:e2e                      # expects a stack on :3105
 *   E2E_BASE_URL=https://dev-api... npm run test:e2e
 *
 * Tier 7 of docs/hardening-plan.md. What belongs here rather than in a unit
 * spec is anything assembled in `main.ts` or by middleware ordering —
 * helmet, CORS, CSRF, the global prefix, the throttler, the exception filter.
 * None of it is reachable from a unit test, and all of it is exactly what a
 * misconfigured deploy gets wrong. Two production-grade bugs were found by
 * writing this file, both of them invisible to the 1072 unit tests:
 *
 *   - `setGlobalPrefix('api')` moved the aamarPay callback routes to
 *     `/api/payments/*` while csrf.ts still exempted `/payments/*`, so every
 *     gateway callback was refused as `invalid csrf token` and no payment
 *     could settle. `csrf.spec.ts` passed throughout: it asserted the
 *     exemption against the same unprefixed paths the code believed in.
 *   - A CSRF rejection, a malformed JSON body and a rejected CORS preflight
 *     all reached the client as **500**, because none of them is a Nest
 *     `HttpException`.
 *
 * BUDGET: every request here shares one IP against the global 100/min
 * throttler baseline (app.module.ts). The suite spends ~35, of which the
 * throttler test alone spends 8 — keep new tests cheap, and keep the
 * throttler test last so a 429 it induces cannot bleed into anything else.
 */

const BASE_URL = (process.env.E2E_BASE_URL ?? 'http://localhost:3105').replace(
  /\/$/,
  '',
);

const REQUEST_TIMEOUT_MS = 15_000;

// Mirrors main.ts. Hard-coded on purpose: importing API_PREFIX from src/ would
// make this agree with the application by construction, and the whole value of
// a black-box test is that it does not.
const API = '/api';

type Reply = {
  status: number;
  text: string;
  headers: Headers;
};

async function request(
  path: string,
  init: RequestInit & { cookies?: string } = {},
): Promise<Reply> {
  const { cookies, ...rest } = init;
  const res = await fetch(`${BASE_URL}${path}`, {
    ...rest,
    headers: {
      ...(rest.headers ?? {}),
      ...(cookies ? { cookie: cookies } : {}),
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    redirect: 'manual',
  });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

const get = (path: string, init?: RequestInit & { cookies?: string }) =>
  request(path, init);

/** `name=value` pairs from every Set-Cookie on the reply, joined for a Cookie header. */
function cookieJar(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
}

describe(`API smoke (${BASE_URL})`, () => {
  jest.setTimeout(60_000);

  // ── Liveness ──────────────────────────────────────────────────────────────

  it('serves the root route under the global prefix', async () => {
    const res = await get(API);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Hello World!');
  });

  it('no longer serves the pre-prefix root', async () => {
    // #36 moved every route under /api. This asserts the move actually
    // happened in the built image rather than only in main.ts — the previous
    // version of this file still expected 200 here and had been red since the
    // prefix landed.
    const res = await get('/');
    expect(res.status).toBe(404);
  });

  it('reports every dependency up on /health', async () => {
    // Deliberately unprefixed: main.ts excludes it so container and LB health
    // checks keep working. If the exclusion is ever dropped this 404s.
    const res = await get('/health');

    // Terminus answers 503 with the same body shape when something is down,
    // so parse before asserting the status to get a useful failure message.
    const body = JSON.parse(res.text) as {
      status: string;
      info?: Record<string, { status: string }>;
      error?: Record<string, unknown>;
    };

    expect(body.error ?? {}).toEqual({});
    expect(res.status).toBe(200);
    expect(body.status).toBe('ok');
    // These two are the dependencies the deploy gate actually cares about.
    expect(body.info?.database?.status).toBe('up');
    expect(body.info?.redis?.status).toBe('up');
  });

  it('returns 404 for an unknown route rather than crashing', async () => {
    const res = await get(`${API}/this-route-does-not-exist`);
    expect(res.status).toBe(404);
  });

  // ── #14 helmet ────────────────────────────────────────────────────────────

  describe('security headers (#14)', () => {
    it('sets helmet defaults on a normal response', async () => {
      const { headers } = await get(API);

      expect(headers.get('x-content-type-options')).toBe('nosniff');
      expect(headers.get('x-frame-options')).toBe('SAMEORIGIN');
      expect(headers.get('referrer-policy')).toBe('no-referrer');
      expect(headers.get('cross-origin-opener-policy')).toBe('same-origin');
      expect(headers.get('content-security-policy')).toContain(
        "default-src 'self'",
      );
      // HSTS only means anything over TLS, but its absence means helmet is not
      // wired at all, which is the regression worth catching.
      expect(headers.get('strict-transport-security')).toContain('max-age=');
    });

    it('does not advertise the framework', async () => {
      const { headers } = await get(API);
      expect(headers.get('x-powered-by')).toBeNull();
    });

    it('sets them on an error response too', async () => {
      // Headers set by middleware are easy to lose on paths that bypass the
      // normal response pipeline — an exception filter writing its own reply
      // is the classic case.
      const { headers } = await get(`${API}/nope`);
      expect(headers.get('x-content-type-options')).toBe('nosniff');
    });
  });

  // ── Swagger ───────────────────────────────────────────────────────────────

  it('does not serve Swagger outside development', async () => {
    // main.ts mounts it only when NODE_ENV === 'development'; the test image
    // and every real deploy run test/production. Asserted by content, not
    // status: Swagger's path collides with the global prefix, so a leak would
    // show up as the docs *replacing* the 200 from GET /api rather than as a
    // new route appearing.
    const root = await get(API);
    expect(root.text).not.toContain('swagger-ui');
    expect(root.text).toContain('Hello World!');

    const json = await get(`${API}-json`);
    expect(json.status).toBe(404);
  });

  // ── #1/#4/#7 access control canary ────────────────────────────────────────

  describe('unauthenticated access (#1, #4, #7)', () => {
    // One cross-tenant route per module. These are the routes that returned
    // whole tables to anyone before Tier 1; a 200 here means a guard was lost
    // in the built image, whatever the unit tests say.
    const guarded = [
      `${API}/user`,
      `${API}/print`,
      `${API}/file-process`,
      `${API}/print-order`,
      `${API}/auth/me`,
      `${API}/print-order/my-printer-orders`,
    ];

    it.each(guarded)('refuses %s without credentials', async (path) => {
      const res = await get(path);
      expect([401, 403]).toContain(res.status);
    });
  });

  // ── #15 CSRF ──────────────────────────────────────────────────────────────

  describe('CSRF (#15)', () => {
    it('refuses a state-changing request with no token, as 403 and not 500', async () => {
      const res = await request(`${API}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'a@b.co', password: 'x' }),
      });

      // The 500 is the regression: csrf-csrf throws an http-errors object,
      // which is not a Nest HttpException, so it fell through the exception
      // filter to a generic 500 and the documented 403 contract was fiction.
      expect(res.status).toBe(403);
      expect(res.text).toContain('invalid csrf token');
    });

    it('accepts one carrying a token from GET /csrf-token', async () => {
      const issued = await get(`${API}/csrf-token`);
      expect(issued.status).toBe(200);
      const { csrfToken } = JSON.parse(issued.text) as { csrfToken: string };
      expect(typeof csrfToken).toBe('string');

      // Deliberately not /auth/login: that route's 5/min budget belongs to the
      // throttler test at the bottom of this file, and spending one here made
      // its 5th attempt come back 429 instead of 401.
      const res = await request(`${API}/print-order`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrfToken,
        },
        cookies: cookieJar(issued.headers),
        body: JSON.stringify({}),
      });

      // Reaching the ValidationPipe *is* the assertion: 400 (`prints` missing)
      // proves the token was accepted, and is unambiguous because a CSRF
      // rejection is a 403. A 403 here would mean the token flow is broken and
      // every state-changing request in production is failing for a reason the
      // client cannot see.
      expect(res.status).toBe(400);
    });

    it('leaves the aamarPay callback routes exempt under the global prefix', async () => {
      // The bug this file was written for. `/payments/ipn` was exempt;
      // `/api/payments/ipn` — the path that actually exists — was not, so the
      // gateway's callbacks were rejected and no payment could settle.
      // A 403 `invalid csrf token` from any of these is that outage.
      for (const route of ['success', 'fail', 'cancel', 'ipn']) {
        const res = await request(`${API}/payments/${route}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ tran_id: 'smoke-test-no-such-transaction' }),
        });

        expect(res.text).not.toContain('invalid csrf token');
        expect(res.status).not.toBe(403);
      }
    });

    it('leaves POST /auth/refresh exempt under the global prefix', async () => {
      // Same prefix-drift trap as the callbacks above, on the route where it
      // costs a session: refresh is the one request that runs *without* a live
      // access token, so a 403 here is the "logged out every 15 minutes" bug
      // whether it comes from a stale CSRF token or from this exemption naming
      // an unprefixed path that no longer exists.
      //
      // 401 is the pass: no refresh_token cookie is presented, so the
      // controller was reached and rejected it on its own terms.
      const res = await request(`${API}/auth/refresh`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });

      expect(res.text).not.toContain('invalid csrf token');
      expect(res.status).toBe(401);
    });

    it('does not exempt a route that merely starts like an exempt one', async () => {
      // Exact match, not prefix match: `/api/payments/failsafe` must still be
      // protected. It does not exist, but CSRF runs as middleware ahead of
      // routing, so the 403 arrives before the 404 would.
      const res = await request(`${API}/payments/failsafe`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(403);
    });
  });

  // ── #7 guest session ──────────────────────────────────────────────────────

  describe('guest session (#7)', () => {
    const setsAnonId = (headers: Headers) =>
      headers
        .getSetCookie()
        .some((cookie) => cookie.split('=')[0].trim() === 'anonId');

    it('does not issue an anonId on a gateway callback', async () => {
      // GuestSessionMiddleware used to be mounted on the whole `payments`
      // group. aamarPay returns the customer by POSTing here cross-site, so the
      // SameSite=Lax cookie is not sent, so the middleware minted a fresh id —
      // and Express put it on the 302 the browser was about to follow. Paying
      // rotated the payer's identity: their order kept the old anonId and
      // vanished from `my-prints`, permanently. Only unit tests of the mount
      // list and this header can see it; nothing about the response body
      // changes.
      const res = await request(`${API}/payments/success`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'tran_id=smoke-test-no-such-transaction',
      });

      expect(setsAnonId(res.headers)).toBe(false);
    });

    it('still issues one on a route a guest can own', async () => {
      // The other half: asserting only the negative above would also pass if
      // the middleware were dropped entirely, which breaks guest checkout.
      // A GET so CSRF (an app.use, ahead of Nest's route middleware) lets it
      // through to be routed at all.
      const res = await get(`${API}/print-order/my-prints`);

      expect(res.status).toBe(200);
      expect(setsAnonId(res.headers)).toBe(true);
    });
  });

  // ── #16 CORS ──────────────────────────────────────────────────────────────

  describe('CORS (#16)', () => {
    it('refuses a preflight from a disallowed origin, without erroring', async () => {
      const res = await request(`${API}/user`, {
        method: 'OPTIONS',
        headers: {
          origin: 'https://evil.example',
          'access-control-request-method': 'GET',
        },
      });

      // No ACAO header is the whole mechanism — the browser blocks the read.
      expect(res.headers.get('access-control-allow-origin')).toBeNull();
      // ...and it must not be a 500. The origin callback used to signal refusal
      // with `new Error(...)`, so every probing origin logged a server fault.
      expect(res.status).toBeLessThan(500);
    });

    it('refuses a credentialed cross-origin GET from a disallowed origin', async () => {
      // The #16 regression specifically: this used to be allowed in every
      // environment except production, so a deploy that forgot NODE_ENV was
      // wide open. NODE_ENV is not production here, which is the point.
      const res = await get(API, {
        headers: { origin: 'https://evil.example' },
      });
      expect(res.headers.get('access-control-allow-origin')).toBeNull();
    });

    it('allows the configured origin', async () => {
      // Guards against "fixed" by refusing everything: CORS_ORIGINS in
      // .env.test is http://localhost:3000.
      const res = await get(API, {
        headers: { origin: 'http://localhost:3000' },
      });
      expect(res.headers.get('access-control-allow-origin')).toBe(
        'http://localhost:3000',
      );
      expect(res.headers.get('access-control-allow-credentials')).toBe('true');
    });
  });

  // ── #28 error shape ───────────────────────────────────────────────────────

  describe('error responses (#28)', () => {
    const leaks = [
      'prisma',
      'PrismaClient',
      'at Object.',
      'node_modules',
      'postgresql://',
      '.ts:',
    ];

    function expectNoInternals(text: string) {
      const haystack = text.toLowerCase();
      for (const needle of leaks) {
        expect(haystack).not.toContain(needle.toLowerCase());
      }
    }

    it('returns an opaque JSON body with a request id on a 404', async () => {
      const res = await get(`${API}/print-order/999999999`);
      expectNoInternals(res.text);
      // 404 (not found / not yours) or 401 depending on session; either way it
      // must be the filter's JSON shape and not a stack.
      expect(res.headers.get('content-type')).toContain('application/json');
      expect(JSON.parse(res.text)).toHaveProperty('requestId');
    });

    it('does not leak a stack trace through a middleware-level error', async () => {
      // Express's default error handler renders `err.stack` into the body
      // whenever NODE_ENV !== 'production'. Anything thrown before Nest's
      // pipeline — CSRF, body-parser — reaches it, so this is the path where a
      // stack is most likely to escape.
      const res = await request(`${API}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'a@b.co', password: 'x' }),
      });
      expectNoInternals(res.text);
      expect(res.text).not.toContain('ForbiddenError:');
    });

    it('answers a malformed JSON body with 400, not 500', async () => {
      const issued = await get(`${API}/csrf-token`);
      const { csrfToken } = JSON.parse(issued.text) as { csrfToken: string };

      const res = await request(`${API}/print-order`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrfToken,
        },
        cookies: cookieJar(issued.headers),
        body: '{"prints": [',
      });

      // body-parser throws an http-errors 400; it used to be reported as a
      // server fault, which makes a client bug indistinguishable from an
      // outage in the dashboards.
      expect(res.status).toBe(400);
      expectNoInternals(res.text);
    });
  });

  // ── installer download ────────────────────────────────────────────────────

  /**
   * `GET /installer.sh` is the one route whose *error* bodies are executed:
   * the published one-liner pipes it into `sudo bash` and people drop curl's
   * `-f`. A JSON refusal here is a remote-code-execution-shaped bug, and it is
   * assembled in main.ts (the prefix exclusion, the CSRF exemption, the
   * controller-scoped filter beating the global JSON one) — none of which a
   * unit test can see.
   *
   * Only the refusals are asserted: the success path reads the script out of R2,
   * and .env.test points R2 at an unreachable host on purpose. Two requests.
   */
  describe('installer download', () => {
    it('refuses a missing key with shell, unprefixed, and not JSON', async () => {
      const res = await get('/installer.sh');

      expect(res.status).toBe(401);
      expect(res.headers.get('content-type')).toContain('text/plain');
      expect(res.text).toBe(
        "echo 'printo: install key required' >&2\nexit 1\n",
      );
      // The failure mode this exists to catch: bash running a JSON blob.
      expect(res.text).not.toContain('{');
    });

    it('answers a non-GET with 405 and Allow, still in shell', async () => {
      // Also proves the CSRF exemption: this middleware runs before routing and
      // would otherwise answer 403 `invalid csrf token` as JSON.
      const res = await request('/installer.sh', { method: 'POST' });

      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('GET, HEAD');
      expect(res.text).not.toContain('invalid csrf token');
      expect(res.text).toBe("echo 'printo: method not allowed' >&2\nexit 1\n");
    });
  });

  // ── #13 throttler — LAST: it deliberately exhausts a limit ────────────────

  describe('rate limiting (#13)', () => {
    // Assumes a fresh 60s window, which `deploy.ps1` stage 4 always has — the
    // throttler's storage is in-process and the container is seconds old. Two
    // `npm run test:e2e` runs inside a minute against the *same* long-lived
    // process will see this fail on attempt 1; restart the API or wait out the
    // window rather than loosening the assertion, since the exact count is the
    // only thing that distinguishes a working limit from a permissive one.
    it('returns 429 after the 5th rapid login', async () => {
      const issued = await get(`${API}/csrf-token`);
      const { csrfToken } = JSON.parse(issued.text) as { csrfToken: string };
      const cookies = cookieJar(issued.headers);

      const attempt = () =>
        request(`${API}/auth/login`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-csrf-token': csrfToken,
          },
          cookies,
          body: JSON.stringify({
            email: 'nobody@example.invalid',
            password: 'wrong-password',
          }),
        });

      const statuses: number[] = [];
      // Serial, not Promise.all: the limit is a count, and a parallel burst
      // can interleave so that which request is the 6th is not deterministic.
      for (let i = 0; i < 8; i++) statuses.push((await attempt()).status);

      // auth.controller.ts sets 5/min on login. The first five must be let
      // through to the credential check (401) and the rest refused.
      expect(statuses.slice(0, 5)).toEqual([401, 401, 401, 401, 401]);
      expect(statuses.slice(5)).toEqual([429, 429, 429]);
    });
  });
});

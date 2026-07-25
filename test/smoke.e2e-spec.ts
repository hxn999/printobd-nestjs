/**
 * Black-box smoke test against a *running container*, not an in-process Nest
 * app. `deploy.ps1` stage 4 brings up docker-compose.test.yml (the freshly
 * built images + throwaway Postgres and Redis) and points E2E_BASE_URL at it,
 * so this exercises the real image: its entrypoint, its baked dist/, its
 * env validation and its Prisma client.
 *
 *   npm run test:e2e                      # expects a stack on :3105
 *   E2E_BASE_URL=https://dev-api... npm run test:e2e
 */

const BASE_URL = (process.env.E2E_BASE_URL ?? 'http://localhost:3105').replace(
  /\/$/,
  '',
);

const REQUEST_TIMEOUT_MS = 15_000;

async function get(path: string) {
  const res = await fetch(`${BASE_URL}${path}`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    redirect: 'manual',
  });
  const text = await res.text();
  return { status: res.status, text, headers: res.headers };
}

describe(`API smoke (${BASE_URL})`, () => {
  jest.setTimeout(60_000);

  it('serves the root route', async () => {
    const res = await get('/');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Hello World!');
  });

  it('reports every dependency up on /health', async () => {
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
    const res = await get('/this-route-does-not-exist');
    expect(res.status).toBe(404);
  });
});

import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { createHash } from 'crypto';

import { AllExceptionsFilter } from '../common/all-exceptions.filter';
import { API_PREFIX } from '../common/api-prefix';
import { InstallerController } from './installer.controller';
import { InstallerScriptService } from './installer-script.service';
import { InstallerFailureThrottleService } from './installer-failure-throttle.service';
import {
  INSTALLER_ROUTE_PATH,
  INSTALL_KEY_FAILURE_LIMIT,
} from './installer.constants';

/**
 * The device-side half of this contract already has a passing test suite:
 * `print-client/tools/fakebackend/installer_test.go`. These are the same cases,
 * because "the real one should pass the fake one's tests too" is what makes the
 * fake worth keeping — see print-client/docs/installer-endpoint.md.
 *
 * The global AllExceptionsFilter is installed here on purpose. It answers
 * `.json(...)` unconditionally, so every refusal case below is also an assertion
 * that InstallerScriptFilter takes it out of the path. A JSON body on this route
 * is not a cosmetic bug: it gets executed by `sudo bash`.
 */
const KEY = 's3cr3t-install-key-at-least-32-characters';
const SCRIPT = '#!/usr/bin/env bash\necho INSTALLED\n';
const DIGEST = createHash('sha256').update(SCRIPT).digest('hex');

describe('InstallerController', () => {
  let app: INestApplication;
  let script: { get: jest.Mock };

  beforeEach(async () => {
    process.env.PRINTO_INSTALL_KEY = KEY;

    script = {
      get: jest
        .fn()
        .mockResolvedValue({ body: Buffer.from(SCRIPT), sha256: DIGEST }),
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [InstallerController],
      providers: [
        { provide: InstallerScriptService, useValue: script },
        InstallerFailureThrottleService,
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalFilters(new AllExceptionsFilter());
    // Mirrors main.ts: the published one-liner has no `/api` in it.
    app.setGlobalPrefix(API_PREFIX, {
      exclude: ['health', INSTALLER_ROUTE_PATH],
    });
    await app.init();
  });

  afterEach(async () => {
    await app.close();
    delete process.env.PRINTO_INSTALL_KEY;
  });

  const server = (): Parameters<typeof request>[0] =>
    app.getHttpServer() as Parameters<typeof request>[0];

  it('serves the script byte for byte, with the digest an operator can check', async () => {
    const res = await request(server())
      .get('/installer.sh')
      .set('X-Install-Key', KEY)
      .expect(200);

    expect(res.text).toBe(SCRIPT);
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
    // A CDN caching this hands the old installer to new machines for hours
    // after a fix.
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-printo-installer-sha256']).toBe(DIGEST);
    expect(res.headers['etag']).toBe(`"${DIGEST}"`);
  });

  it('is served outside the /api prefix, where the published one-liner points', async () => {
    await request(server())
      .get('/api/installer.sh')
      .set('X-Install-Key', KEY)
      .expect(404);
  });

  it.each([
    ['header', '/installer.sh', ['X-Install-Key', KEY] as const],
    ['bearer', '/installer.sh', ['Authorization', `Bearer ${KEY}`] as const],
    ['query', `/installer.sh?key=${encodeURIComponent(KEY)}`, null],
  ])('accepts the key over %s', async (_name, path, header) => {
    const req = request(server()).get(path);
    if (header) req.set(header[0], header[1]);
    await req.expect(200);
  });

  /**
   * The case that matters most. The documented one-liner pipes into `sudo bash`
   * and people drop curl's `-f`, so a refusal has to be shell that does nothing
   * but complain.
   */
  describe('refusals are harmless shell', () => {
    it.each([
      ['no key at all', '/installer.sh', null],
      [
        'wrong key, same length',
        '/installer.sh',
        ['X-Install-Key', KEY.slice(0, -1) + 'X'] as const,
      ],
      [
        'wrong key, different length',
        '/installer.sh',
        ['X-Install-Key', 'nope'] as const,
      ],
      ['empty query key', '/installer.sh?key=', null],
      [
        'malformed authorization',
        '/installer.sh',
        ['Authorization', `Basic ${KEY}`] as const,
      ],
    ])('%s', async (_name, path, header) => {
      const req = request(server()).get(path);
      if (header) req.set(header[0], header[1]);
      const res = await req.expect(401);

      expect(res.text).not.toContain('INSTALLED');
      expect(res.text).toMatch(/^echo 'printo: /);
      expect(res.text).toContain('\nexit 1\n');
      // JSON here would be executed by bash, one `command not found` at a time.
      expect(res.text).not.toContain('{');
      expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
    });

    it('distinguishes a forgotten key from a wrong one', async () => {
      const missing = await request(server()).get('/installer.sh').expect(401);
      const wrong = await request(server())
        .get('/installer.sh')
        .set('X-Install-Key', 'nope')
        .expect(401);

      expect(missing.text).toContain('install key required');
      expect(wrong.text).toContain('invalid install key');
    });

    it('never reports success when the script cannot be read', async () => {
      script.get.mockRejectedValue(new Error('r2 is down'));

      const res = await request(server())
        .get('/installer.sh')
        .set('X-Install-Key', KEY)
        .expect(500);

      expect(res.text).toBe(
        "echo 'printo: installer temporarily unavailable' >&2\nexit 1\n",
      );
      // Not the bucket's error message, not a stack, not JSON.
      expect(res.text).not.toContain('r2 is down');
    });
  });

  it('answers HEAD with the headers and no body', async () => {
    const res = await request(server())
      .head('/installer.sh')
      .set('X-Install-Key', KEY)
      .expect(200);

    expect(res.text).toBeFalsy();
    expect(res.headers['x-printo-installer-sha256']).toBe(DIGEST);
  });

  /**
   * Express answers a conditional GET whose `If-None-Match` matches the ETag we
   * set with a bodiless 304. `curl` sends no such header, so the published
   * one-liner never sees this — and if some proxy did, an empty body piped into
   * bash is a no-op rather than a hazard. Pinned because it is behaviour we get
   * from the framework rather than choose, and the next person reading the
   * handler will not find it there.
   */
  it('answers a matching If-None-Match with 304 and no body', async () => {
    const res = await request(server())
      .get('/installer.sh')
      .set('X-Install-Key', KEY)
      .set('If-None-Match', `"${DIGEST}"`);

    expect(res.status).toBe(304);
    expect(res.text).toBeFalsy();
  });

  it('refuses other methods with 405 and Allow, even with a valid key', async () => {
    const res = await request(server())
      .post('/installer.sh')
      .set('X-Install-Key', KEY)
      .expect(405);

    expect(res.headers['allow']).toBe('GET, HEAD');
    expect(res.text).toMatch(
      /^echo 'printo: method not allowed' >&2\nexit 1\n/,
    );
    // A POST with a good key is a method problem; answering 401 would send
    // someone hunting a key problem that does not exist.
    expect(res.text).not.toContain('install key');
  });

  describe('failed-key throttling', () => {
    it('blocks an address that has spent its budget, in shell', async () => {
      for (let i = 0; i < INSTALL_KEY_FAILURE_LIMIT; i++) {
        await request(server())
          .get('/installer.sh')
          .set('X-Install-Key', 'guess')
          .expect(401);
      }

      const res = await request(server())
        .get('/installer.sh')
        .set('X-Install-Key', 'guess')
        .expect(429);

      expect(res.text).toBe(
        "echo 'printo: too many requests, try again shortly' >&2\nexit 1\n",
      );
    });

    it('does not count successful downloads against the budget', async () => {
      for (let i = 0; i < INSTALL_KEY_FAILURE_LIMIT * 2; i++) {
        await request(server())
          .get('/installer.sh')
          .set('X-Install-Key', KEY)
          .expect(200);
      }
    });

    it('does not count a missing key, which is a forgotten flag and not a guess', async () => {
      for (let i = 0; i < INSTALL_KEY_FAILURE_LIMIT * 2; i++) {
        await request(server()).get('/installer.sh').expect(401);
      }

      await request(server())
        .get('/installer.sh')
        .set('X-Install-Key', KEY)
        .expect(200);
    });
  });

  it('refuses everything when the key is unset in the environment', async () => {
    delete process.env.PRINTO_INSTALL_KEY;

    // env.validation.ts stops the app booting without it; this covers someone
    // editing the environment of a running container.
    const res = await request(server())
      .get('/installer.sh')
      .set('X-Install-Key', KEY)
      .expect(401);

    expect(res.text).toContain('invalid install key');
  });
});

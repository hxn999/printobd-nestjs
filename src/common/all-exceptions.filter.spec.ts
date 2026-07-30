import { ArgumentsHost, ForbiddenException, Logger } from '@nestjs/common';
import createHttpError from 'http-errors';
import { AllExceptionsFilter } from './all-exceptions.filter';
import { Prisma } from 'src/generated/prisma/client';

/**
 * #28's boundary: what may reach the caller and what may not.
 *
 * The `expose`-keyed branch here exists because errors thrown by *Express*
 * middleware — `doubleCsrfProtection` (csrf.ts) and body-parser — are
 * `http-errors` objects rather than Nest `HttpException`s, so they fell to the
 * generic branch and every one of them was reported as a 500. That made a
 * rejected CSRF token indistinguishable from an outage, both to the client and
 * in the logs. test/smoke.e2e-spec.ts pins the two cases that actually occur
 * against a running container; what is worth asserting *here* is the other
 * direction — everything the branch must refuse to unwrap, since each of those
 * is a way for an internal message to escape.
 */
describe('AllExceptionsFilter', () => {
  let filter: AllExceptionsFilter;
  let json: jest.Mock;
  let status: jest.Mock;
  let host: ArgumentsHost;

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    json = jest.fn();
    status = jest.fn(() => ({ json }));
    host = {
      switchToHttp: () => ({
        getResponse: () => ({ status }),
        getRequest: () => ({ method: 'POST', url: '/api/auth/login' }),
      }),
    } as unknown as ArgumentsHost;

    filter = new AllExceptionsFilter();
  });

  afterEach(() => jest.restoreAllMocks());

  const reply = () => ({
    status: status.mock.calls[0][0] as number,
    body: json.mock.calls[0][0] as {
      statusCode: number;
      message: string;
      requestId: string;
    },
  });

  it('passes a Nest HttpException through unchanged', () => {
    filter.catch(new ForbiddenException('Nope'), host);

    expect(reply().status).toBe(403);
    expect(reply().body.message).toBe('Nope');
    expect(reply().body.requestId).toEqual(expect.any(String));
  });

  describe('errors from Express middleware (http-errors)', () => {
    it('surfaces a CSRF rejection as its own 403, not a 500', () => {
      // The exact object csrf-csrf hands to next().
      filter.catch(createHttpError(403, 'invalid csrf token'), host);

      expect(reply().status).toBe(403);
      expect(reply().body.message).toBe('invalid csrf token');
    });

    it('surfaces a malformed JSON body as 400', () => {
      // body-parser decorates a SyntaxError rather than throwing a fresh error,
      // so the branch has to work on something that is not an http-errors
      // instance in the `instanceof` sense.
      const err = Object.assign(
        new SyntaxError('Unexpected end of JSON input'),
        {
          status: 400,
          statusCode: 400,
          expose: true,
          type: 'entity.parse.failed',
        },
      );
      filter.catch(err, host);

      expect(reply().status).toBe(400);
      expect(reply().body.message).toBe('Unexpected end of JSON input');
    });

    it('reads statusCode when status is absent', () => {
      filter.catch(
        { expose: true, statusCode: 413, message: 'request entity too large' },
        host,
      );

      expect(reply().status).toBe(413);
    });

    it('logs it at warn, not error — a caller mistake must not page anyone', () => {
      const warn = jest.spyOn(Logger.prototype, 'warn');
      const error = jest.spyOn(Logger.prototype, 'error');

      filter.catch(createHttpError(403, 'invalid csrf token'), host);

      expect(warn).toHaveBeenCalledTimes(1);
      expect(error).not.toHaveBeenCalled();
    });
  });

  describe('what the exposable branch must refuse to unwrap', () => {
    // Each of these is a route by which an internal message could reach the
    // caller if the guard were loosened, so they are asserted individually
    // rather than as one "invalid input" case.
    const opaque: [string, unknown][] = [
      [
        'a 5xx http-error (expose is false — the library says so itself)',
        createHttpError(500, 'connect ECONNREFUSED 10.0.0.7:5432'),
      ],
      [
        'a 4xx-shaped object that never set expose',
        { status: 400, message: 'column "password" does not exist' },
      ],
      [
        'expose set to a truthy non-true value',
        { expose: 1, status: 400, message: 'internal detail' },
      ],
      [
        'a status outside 4xx',
        { expose: true, status: 302, message: 'internal detail' },
      ],
      [
        'a non-integer status',
        { expose: true, status: 400.5, message: 'internal detail' },
      ],
      [
        'an unparseable status',
        { expose: true, status: 'bad-request', message: 'internal detail' },
      ],
      ['a missing message', { expose: true, status: 400 }],
      ['an empty message', { expose: true, status: 400, message: '' }],
      ['a plain Error', new Error('DATABASE_URL=postgresql://u:p@host/db')],
      ['a string', 'raw failure text'],
      ['null', null],
    ];

    it.each(opaque)(
      'answers 500 with an opaque body for %s',
      (_label, thrown) => {
        filter.catch(thrown, host);

        expect(reply().status).toBe(500);
        expect(reply().body.message).toBe('Internal server error');
        expect(reply().body.requestId).toEqual(expect.any(String));
      },
    );

    it('still maps Prisma error codes rather than treating them as exposable', () => {
      const err = new Prisma.PrismaClientKnownRequestError('Unique failed', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: ['email'] },
      });
      filter.catch(err, host);

      expect(reply().status).toBe(409);
      expect(reply().body.message).toBe(
        'A record with this value already exists',
      );
      // Prisma's own message and meta (the column name) stay server-side.
      expect(JSON.stringify(reply().body)).not.toContain('email');
    });
  });
});

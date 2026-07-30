import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Request, Response } from 'express';
import { Prisma } from 'src/generated/prisma/client';

/**
 * Errors thrown by Express-level middleware rather than by Nest.
 *
 * `doubleCsrfProtection` (csrf.ts) and body-parser both signal failure with an
 * `http-errors` object, which is *not* a Nest `HttpException` — so both used to
 * fall through to the generic branch below and reach the client as a **500**.
 * A rejected CSRF token reported itself as a server fault (the documented
 * contract says 403) and a malformed JSON body did too, which means a client
 * could not tell "re-fetch your token" from "the API is broken", and neither
 * could a dashboard.
 *
 * `expose` is http-errors' own contract for "this message is safe to send to
 * the caller" — true for 4xx, false for 5xx — so keying off it keeps #28's
 * boundary intact: a 5xx from the same library still gets an opaque message.
 */
function asExposableClientError(
  exception: unknown,
): { status: number; message: string } | null {
  if (typeof exception !== 'object' || exception === null) return null;

  const candidate = exception as {
    expose?: unknown;
    status?: unknown;
    statusCode?: unknown;
    message?: unknown;
  };
  if (candidate.expose !== true) return null;

  const status = Number(candidate.status ?? candidate.statusCode);
  if (!Number.isInteger(status) || status < 400 || status > 499) return null;
  if (typeof candidate.message !== 'string' || candidate.message.length === 0) {
    return null;
  }

  return { status, message: candidate.message };
}

// #28: everything not thrown deliberately as an HttpException — a raw Prisma
// or JS Error — used to reach the client verbatim (column/constraint names,
// occasionally connection strings). This is the one place that boundary is
// enforced: log the real error server-side with a request id, return an
// opaque message to the caller.
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();
    const requestId = randomUUID();

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      // Already a deliberate, safe response shape (ValidationPipe errors,
      // UnauthorizedException('Invalid credentials'), etc.) — pass through.
      response
        .status(status)
        .json(
          typeof body === 'string'
            ? { statusCode: status, message: body, requestId }
            : { ...(body as object), requestId },
        );
      return;
    }

    const clientError = asExposableClientError(exception);
    if (clientError) {
      // Logged at warn, not error: a missing CSRF token or a truncated body is
      // a caller problem, and paging on it would bury the real 500s. It is
      // still logged, because a *sustained* run of them is how a broken
      // exemption list or a stale frontend token shows up.
      this.logger.warn(
        `[${requestId}] ${request.method} ${request.url} -> ${clientError.status} ${clientError.message}`,
      );
      response.status(clientError.status).json({
        statusCode: clientError.status,
        message: clientError.message,
        requestId,
      });
      return;
    }

    let status: number = HttpStatus.INTERNAL_SERVER_ERROR;
    let message = 'Internal server error';

    if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      // P2002 unique constraint, P2025 not found are the only ones worth a
      // distinct client-facing status; everything else is a 500 — the point
      // is never to forward Prisma's own message or meta (table/column
      // names) to the caller.
      if (exception.code === 'P2002') {
        status = HttpStatus.CONFLICT;
        message = 'A record with this value already exists';
      } else if (exception.code === 'P2025') {
        status = HttpStatus.NOT_FOUND;
        message = 'Record not found';
      } else {
        status = HttpStatus.BAD_REQUEST;
        message = 'Invalid request';
      }
    }

    this.logger.error(
      `[${requestId}] ${request.method} ${request.url} -> ${
        exception instanceof Error ? exception.stack : String(exception)
      }`,
    );

    response.status(status).json({ statusCode: status, message, requestId });
  }
}

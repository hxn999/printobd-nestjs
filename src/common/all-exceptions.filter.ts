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
      response.status(status).json(
        typeof body === 'string'
          ? { statusCode: status, message: body, requestId }
          : { ...(body as object), requestId },
      );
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

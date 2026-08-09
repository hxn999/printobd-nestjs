import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Response } from 'express';
import { InstallerRefusal } from './installer-refusal';
import {
  INSTALLER_ALLOWED_METHODS,
  INSTALLER_METHOD_MESSAGE,
  INSTALLER_THROTTLED_MESSAGE,
  INSTALLER_UNAVAILABLE_MESSAGE,
  INSTALL_KEY_INVALID_MESSAGE,
} from './installer.constants';

/**
 * Renders every failure of `GET /installer.sh` as a harmless bash script.
 *
 * THIS IS THE PART THAT IS EASY TO GET WRONG. The documented one-liner pipes
 * straight into `sudo bash`. With `curl -f` the error body is discarded, but
 * people drop the `-f`, and then whatever is in this body runs as root. The
 * global AllExceptionsFilter answers `.json(...)` unconditionally, and a JSON
 * blob under bash is a spray of `command not found` — occasionally a destructive
 * one. Two lines of shell are a clear message and a clean exit instead.
 *
 * Bound with `@UseFilters()` on InstallerController only, which is what takes
 * the global filter out of the path for this route. It is `@Catch()`-all on
 * purpose: a bug in this module must degrade to "installer temporarily
 * unavailable", never to JSON.
 */
@Catch()
export class InstallerScriptFilter implements ExceptionFilter {
  private readonly logger = new Logger(InstallerScriptFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();

    const { status, message, headers } = this.describe(exception);

    if (status >= 500) {
      // A refusal the caller caused is not worth an error log (the route is
      // internet-facing and unauthenticated by definition, so wrong keys are
      // background noise). A 5xx is ours.
      this.logger.error(
        `installer.sh failed: ${
          exception instanceof Error ? exception.stack : String(exception)
        }`,
      );
    }

    response.setHeader('Content-Type', 'text/plain; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    for (const [name, value] of Object.entries(headers)) {
      response.setHeader(name, value);
    }

    // `echo '...'`: single quotes stop the shell from expanding anything in the
    // message, so the sanitiser below only has to keep the quoting itself
    // well-formed. Express drops the body on a HEAD for us.
    response.status(status).send(`echo 'printo: ${message}' >&2\nexit 1\n`);
  }

  private describe(exception: unknown): {
    status: number;
    message: string;
    headers: Record<string, string>;
  } {
    if (exception instanceof InstallerRefusal) {
      return {
        status: exception.getStatus(),
        message: this.sanitize(exception.shellMessage),
        headers: exception.headers,
      };
    }

    // Anything else that reached here came from Nest itself (a guard, a pipe,
    // the router's 404) or is a bug. The caller is a shell pipe, never a
    // debugger, so the exception's own message is deliberately discarded in
    // favour of the fixed vocabulary in installer.constants.ts.
    if (exception instanceof HttpException) {
      const status = exception.getStatus() as HttpStatus;
      switch (status) {
        case HttpStatus.METHOD_NOT_ALLOWED:
          return {
            status,
            message: INSTALLER_METHOD_MESSAGE,
            headers: { Allow: INSTALLER_ALLOWED_METHODS },
          };
        case HttpStatus.TOO_MANY_REQUESTS:
          return {
            status,
            message: INSTALLER_THROTTLED_MESSAGE,
            headers: {},
          };
        case HttpStatus.UNAUTHORIZED:
        case HttpStatus.FORBIDDEN:
          return { status, message: INSTALL_KEY_INVALID_MESSAGE, headers: {} };
        default:
          return {
            status,
            message: INSTALLER_UNAVAILABLE_MESSAGE,
            headers: {},
          };
      }
    }

    return {
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      message: INSTALLER_UNAVAILABLE_MESSAGE,
      headers: {},
    };
  }

  /**
   * Backstop for the "no single quotes" rule in installer.constants.ts.
   *
   * The messages are constants and none of them contains a quote today, so this
   * never fires — it exists because the cost of it firing is a broken script
   * running as root, and the cost of the check is a `replace`.
   */
  private sanitize(message: string): string {
    return message.replace(/[^\x20-\x7e]/g, ' ').replace(/'/g, '');
  }
}

import { HttpException, HttpStatus } from '@nestjs/common';
import {
  INSTALLER_ALLOWED_METHODS,
  INSTALLER_METHOD_MESSAGE,
  INSTALLER_THROTTLED_MESSAGE,
  INSTALLER_UNAVAILABLE_MESSAGE,
  INSTALL_KEY_INVALID_MESSAGE,
  INSTALL_KEY_REQUIRED_MESSAGE,
} from './installer.constants';

/**
 * A refusal from the installer route, carrying the exact sentence that will be
 * echoed into the caller's shell.
 *
 * It extends `HttpException` so Nest's normal machinery (and any guard or pipe
 * that runs before the handler) keeps working, but the message is not a
 * developer-facing string: it is the line a shop owner reads at 2am, and it is
 * about to be interpolated into a bash script.
 */
export class InstallerRefusal extends HttpException {
  constructor(
    status: number,
    readonly shellMessage: string,
    /** Extra response headers this particular refusal must carry (405 → Allow). */
    readonly headers: Record<string, string> = {},
  ) {
    super(shellMessage, status);
  }

  static noKey(): InstallerRefusal {
    return new InstallerRefusal(
      HttpStatus.UNAUTHORIZED,
      INSTALL_KEY_REQUIRED_MESSAGE,
    );
  }

  static badKey(): InstallerRefusal {
    return new InstallerRefusal(
      HttpStatus.UNAUTHORIZED,
      INSTALL_KEY_INVALID_MESSAGE,
    );
  }

  static methodNotAllowed(): InstallerRefusal {
    return new InstallerRefusal(
      HttpStatus.METHOD_NOT_ALLOWED,
      INSTALLER_METHOD_MESSAGE,
      { Allow: INSTALLER_ALLOWED_METHODS },
    );
  }

  static throttled(): InstallerRefusal {
    return new InstallerRefusal(
      HttpStatus.TOO_MANY_REQUESTS,
      INSTALLER_THROTTLED_MESSAGE,
    );
  }

  static unavailable(): InstallerRefusal {
    return new InstallerRefusal(
      HttpStatus.INTERNAL_SERVER_ERROR,
      INSTALLER_UNAVAILABLE_MESSAGE,
    );
  }
}

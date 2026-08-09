import { All, Controller, Logger, Req, Res, UseFilters } from '@nestjs/common';
import { Request, Response } from 'express';
import {
  InstallerScript,
  InstallerScriptService,
} from './installer-script.service';
import { InstallerFailureThrottleService } from './installer-failure-throttle.service';
import { InstallerScriptFilter } from './installer-script.filter';
import { InstallerRefusal } from './installer-refusal';
import {
  clientAddress,
  matchesInstallKey,
  presentedInstallKey,
} from './install-key';
import { INSTALLER_ROUTE_PATH } from './installer.constants';

/**
 * `GET /installer.sh` — the gated download a fresh machine starts from.
 *
 *   curl -fsSL -H 'X-Install-Key: <key>' https://api.printobd.com/installer.sh | sudo bash
 *
 * **The key gates the download and nothing else.** `installer.sh` contains no
 * secrets; it is public client code. The gate stops the URL from being handed
 * around and casually scraped, and that is the whole of its job. Whether a
 * device may actually join the fleet is decided later, at check-in, by the
 * backend account the installer logs in with (see devices/check-in.service.ts).
 * Nothing about fleet admission may be built on this key.
 *
 * Two structural details that are easy to undo by accident:
 *
 *  - The route is OUTSIDE the `/api` prefix (`exclude` in main.ts) because the
 *    published one-liner has no `/api` in it, and it is CSRF-exempt (csrf.ts)
 *    because the CSRF middleware runs before routing and would otherwise answer
 *    a non-GET with JSON — see below for why JSON here is dangerous.
 *  - `@All`, not `@Get`. An unmatched method would otherwise be Nest's JSON 404
 *    instead of the 405 this contract owes the caller, and every byte this route
 *    emits ends up in a `sudo bash` pipe. InstallerScriptFilter is what keeps
 *    that true for failures; the checks below are in the same order as the
 *    reference implementation, print-client/tools/fakebackend/installer.go.
 */
@Controller()
@UseFilters(InstallerScriptFilter)
export class InstallerController {
  private readonly logger = new Logger(InstallerController.name);

  constructor(
    private readonly script: InstallerScriptService,
    private readonly throttle: InstallerFailureThrottleService,
  ) {}

  @All(INSTALLER_ROUTE_PATH)
  async serve(@Req() req: Request, @Res() res: Response): Promise<void> {
    // Method first, before the key: a POST with a perfectly good key is still a
    // 405, and answering 401 there would send someone hunting a key problem
    // that does not exist.
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      throw InstallerRefusal.methodNotAllowed();
    }

    const address = clientAddress(req);
    if (this.throttle.isBlocked(address)) {
      throw InstallerRefusal.throttled();
    }

    const presented = presentedInstallKey(req);
    if (presented === null) {
      // Not counted against the failure budget: no key at all is a forgotten
      // `-H`, not a guess, and it reveals nothing to whoever sent it.
      this.logger.warn('installer.sh refused: no key presented');
      throw InstallerRefusal.noKey();
    }
    if (!matchesInstallKey(presented)) {
      // The presented value is never logged, here or anywhere else.
      this.logger.warn('installer.sh refused: wrong key');
      this.throttle.recordFailure(address);
      throw InstallerRefusal.badKey();
    }

    let installer: InstallerScript;
    try {
      installer = await this.script.get();
    } catch (error) {
      // The filter logs the cause; the caller gets shell, never a stack.
      throw new InstallerRefusalFromCause(error);
    }

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    // `no-store` matters: with a long TTL a CDN keeps handing the old installer
    // to new machines for hours after a fix.
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Lets an operator verify the download without fetching it a second time.
    res.setHeader('X-Printo-Installer-Sha256', installer.sha256);
    res.setHeader('ETag', `"${installer.sha256}"`);
    res.setHeader('Content-Length', String(installer.body.length));

    if (req.method === 'HEAD') {
      // Same headers, no body — `res.end()` rather than `send`, so Express is
      // not tempted to recompute Content-Length from an empty body.
      res.status(200).end();
      return;
    }

    res.status(200).send(installer.body);
  }
}

/**
 * Preserves the underlying error for the filter's 5xx log while still rendering
 * as the fixed "installer temporarily unavailable" shell refusal.
 */
class InstallerRefusalFromCause extends InstallerRefusal {
  constructor(readonly cause: unknown) {
    const refusal = InstallerRefusal.unavailable();
    super(refusal.getStatus(), refusal.shellMessage);
    this.stack =
      cause instanceof Error ? cause.stack : `${String(cause)}\n${this.stack}`;
  }
}

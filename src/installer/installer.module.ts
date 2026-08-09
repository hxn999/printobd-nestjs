import { Module } from '@nestjs/common';
import { InstallerController } from './installer.controller';
import { InstallerScriptService } from './installer-script.service';
import { InstallerFailureThrottleService } from './installer-failure-throttle.service';

/**
 * The gated `installer.sh` download. Nothing else in the app depends on it, and
 * it depends on nothing but R2 — a fresh machine has no account, no device row
 * and no session yet, so there is no database work to do here.
 *
 * R2 is reached through the credential-based helper in r2.client.ts rather than
 * R2Service: the script is served as bytes through this process, not as a
 * presigned redirect, because the caller is `curl | bash` and a redirect to a
 * signed URL is one more thing that can fail in front of `sudo`.
 */
@Module({
  controllers: [InstallerController],
  providers: [InstallerScriptService, InstallerFailureThrottleService],
})
export class InstallerModule {}

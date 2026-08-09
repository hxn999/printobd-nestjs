import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { createHash } from 'crypto';
import { getR2ObjectBuffer } from 'src/r2/r2.client';
import {
  INSTALLER_CACHE_TTL_MS,
  INSTALLER_OBJECT_KEY,
} from './installer.constants';

export type InstallerScript = {
  body: Buffer;
  /** Lowercase hex sha256 of `body`, served as X-Printo-Installer-Sha256/ETag. */
  sha256: string;
};

/**
 * Holds the bytes of `installer.sh` that CI published to the release bucket.
 *
 * Three properties, each of which exists because of how this is consumed:
 *
 *  - **Cached with a short TTL.** Every install is one GET; a bucket round trip
 *    per request would put R2's availability directly in the path of a shop
 *    setting up a machine.
 *  - **Last-good fallback.** If a refresh fails, the previous copy keeps being
 *    served. A bucket blip should degrade to a slightly stale installer, not to
 *    no installs at all.
 *  - **Single-flight.** Concurrent callers share one in-flight fetch rather than
 *    stampeding the bucket the moment the TTL lapses.
 *
 * The digest is computed here rather than read from the `installer.sh.sha256`
 * sidecar CI also uploads: two sources for one fact can disagree, and the one
 * that matters is the bytes we are actually about to send.
 */
@Injectable()
export class InstallerScriptService implements OnModuleInit {
  private readonly logger = new Logger(InstallerScriptService.name);

  private cached: InstallerScript | null = null;
  private fetchedAt = 0;
  private inFlight: Promise<InstallerScript> | null = null;

  /**
   * Warm the cache at boot so the first shop to install does not pay for the
   * bucket round trip. A failure here is logged and swallowed on purpose: the
   * API must still start (and still serve orders) when R2 is unreachable.
   */
  async onModuleInit(): Promise<void> {
    try {
      await this.get();
    } catch {
      this.logger.warn(
        `could not preload ${INSTALLER_OBJECT_KEY} at boot; will retry on first request`,
      );
    }
  }

  async get(now = Date.now()): Promise<InstallerScript> {
    if (this.cached && now - this.fetchedAt < INSTALLER_CACHE_TTL_MS) {
      return this.cached;
    }
    if (this.inFlight) return this.inFlight;

    this.inFlight = this.refresh(now).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async refresh(now: number): Promise<InstallerScript> {
    try {
      const body = await getR2ObjectBuffer(INSTALLER_OBJECT_KEY);
      const sha256 = createHash('sha256').update(body).digest('hex');

      if (this.cached?.sha256 !== sha256) {
        this.logger.log(
          `installer.sh refreshed: ${body.length} bytes sha256=${sha256.slice(0, 12)}`,
        );
      }

      this.cached = { body, sha256 };
      this.fetchedAt = now;
      return this.cached;
    } catch (error) {
      if (this.cached) {
        // Serving stale beats serving nothing. The timestamp is NOT advanced, so
        // the next request retries rather than waiting out another full TTL.
        this.logger.warn(
          `installer.sh refresh failed, serving the last good copy: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return this.cached;
      }
      throw error;
    }
  }
}

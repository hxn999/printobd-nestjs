import { Injectable } from '@nestjs/common';
import {
  INSTALL_KEY_FAILURE_LIMIT,
  INSTALL_KEY_FAILURE_WINDOW_MS,
  INSTALL_KEY_TRACKED_IPS_MAX,
} from './installer.constants';

type Window = { count: number; startedAt: number };

/**
 * Per-IP budget for *failed* install-key attempts.
 *
 * The app already has a global `ThrottlerGuard` (100/min), and this does not
 * replace it — it adds the rule the contract actually asks for: count only
 * failures. A guard cannot express that, because it decides before the handler
 * knows whether the key was good, and the difference matters. A shop on a hotel
 * wifi retrying a *correct* key ten times must still get its installer; ten
 * *wrong* keys from one address is someone guessing.
 *
 * Deliberately in-process and approximate. The API runs as a single container
 * today (the ThrottlerModule's default storage makes the same assumption), and
 * the fallback if that stops being true is that an attacker gets N tries per
 * instance instead of N — still bounded, still far below what brute-forcing a
 * 32-character key needs.
 */
@Injectable()
export class InstallerFailureThrottleService {
  private readonly windows = new Map<string, Window>();

  /** True when this address has spent its failure budget for the window. */
  isBlocked(address: string, now = Date.now()): boolean {
    const window = this.windows.get(address);
    if (!window) return false;
    if (now - window.startedAt >= INSTALL_KEY_FAILURE_WINDOW_MS) {
      this.windows.delete(address);
      return false;
    }
    return window.count >= INSTALL_KEY_FAILURE_LIMIT;
  }

  /** Record one failed key attempt. Successes never call this. */
  recordFailure(address: string, now = Date.now()): void {
    const window = this.windows.get(address);
    if (!window || now - window.startedAt >= INSTALL_KEY_FAILURE_WINDOW_MS) {
      this.prune(now);
      this.windows.set(address, { count: 1, startedAt: now });
      return;
    }
    window.count += 1;
  }

  /**
   * Drops expired windows, and — if the map is still at its ceiling — the oldest
   * ones. The keys come from unauthenticated request headers, so without a wall
   * this map is a memory leak with a network interface in front of it.
   */
  private prune(now: number): void {
    for (const [address, window] of this.windows) {
      if (now - window.startedAt >= INSTALL_KEY_FAILURE_WINDOW_MS) {
        this.windows.delete(address);
      }
    }

    if (this.windows.size < INSTALL_KEY_TRACKED_IPS_MAX) return;

    const oldestFirst = [...this.windows.entries()].sort(
      (a, b) => a[1].startedAt - b[1].startedAt,
    );
    const excess = this.windows.size - INSTALL_KEY_TRACKED_IPS_MAX + 1;
    for (const [address] of oldestFirst.slice(0, excess)) {
      this.windows.delete(address);
    }
  }
}

import { InstallerFailureThrottleService } from './installer-failure-throttle.service';
import {
  INSTALL_KEY_FAILURE_LIMIT,
  INSTALL_KEY_FAILURE_WINDOW_MS,
  INSTALL_KEY_TRACKED_IPS_MAX,
} from './installer.constants';

describe('InstallerFailureThrottleService', () => {
  let throttle: InstallerFailureThrottleService;
  const t0 = 1_000_000;

  beforeEach(() => {
    throttle = new InstallerFailureThrottleService();
  });

  const failTimes = (address: string, times: number, now = t0) => {
    for (let i = 0; i < times; i++) throttle.recordFailure(address, now);
  };

  it('allows an address that has never failed', () => {
    expect(throttle.isBlocked('1.2.3.4', t0)).toBe(false);
  });

  it('blocks only after the budget is spent', () => {
    failTimes('1.2.3.4', INSTALL_KEY_FAILURE_LIMIT - 1);
    expect(throttle.isBlocked('1.2.3.4', t0)).toBe(false);

    throttle.recordFailure('1.2.3.4', t0);
    expect(throttle.isBlocked('1.2.3.4', t0)).toBe(true);
  });

  it('blocks one address without touching another', () => {
    failTimes('1.2.3.4', INSTALL_KEY_FAILURE_LIMIT);

    expect(throttle.isBlocked('1.2.3.4', t0)).toBe(true);
    expect(throttle.isBlocked('5.6.7.8', t0)).toBe(false);
  });

  it('forgets the failures once the window has passed', () => {
    failTimes('1.2.3.4', INSTALL_KEY_FAILURE_LIMIT);

    expect(
      throttle.isBlocked('1.2.3.4', t0 + INSTALL_KEY_FAILURE_WINDOW_MS),
    ).toBe(false);
  });

  it('starts a fresh window rather than resuming the old count', () => {
    failTimes('1.2.3.4', INSTALL_KEY_FAILURE_LIMIT);
    const later = t0 + INSTALL_KEY_FAILURE_WINDOW_MS;

    throttle.recordFailure('1.2.3.4', later);

    expect(throttle.isBlocked('1.2.3.4', later)).toBe(false);
  });

  /**
   * The keys come from unauthenticated request headers. Without a ceiling this
   * map is a memory leak with a network interface in front of it.
   */
  it('keeps the tracked-address map bounded', () => {
    for (let i = 0; i <= INSTALL_KEY_TRACKED_IPS_MAX + 50; i++) {
      // Same timestamp, so nothing expires and only the cap can bound this.
      throttle.recordFailure(`10.0.${Math.floor(i / 256)}.${i % 256}`, t0);
    }

    const size = (throttle as unknown as { windows: Map<string, unknown> })
      .windows.size;
    expect(size).toBeLessThanOrEqual(INSTALL_KEY_TRACKED_IPS_MAX);
  });
});

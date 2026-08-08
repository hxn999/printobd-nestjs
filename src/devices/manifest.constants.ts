/**
 * The half of the update contract the *device* enforces.
 *
 * Everything in this file mirrors a check in the print client's
 * `updater/manifest.go#Validate`. A manifest that violates any of it is
 * rejected on the device and the update silently never happens — so these are
 * not defensive niceties, they are the shape the response must have to be
 * usable at all. Kept together, and named after the device-side rule, so the
 * next person changing the manifest can see what they are bound by.
 */

/**
 * The version string becomes a directory name on the device
 * (`versions/<version>`), which is why the character set is closed rather than
 * "anything without a slash": this is the path-traversal guard.
 */
export const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Lowercase hex, exactly 64 chars. An uppercase digest fails on the device. */
export const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/** 200 MiB, matching `maxArtifactBytes`. A larger artifact is refused. */
export const MAX_ARTIFACT_BYTES = 200 * 1024 * 1024;

/**
 * Both components ship as a matched pair, always, even when only one changed:
 * the updater compares its own bytes against the manifest to decide whether it
 * needs to restart itself, and a missing entry fails validation outright.
 */
export const REQUIRED_COMPONENTS = ['client', 'updater'] as const;
export type ReleaseComponent = (typeof REQUIRED_COMPONENTS)[number];

/**
 * `GOOS-GOARCH`, except 32-bit arm which the device reports as `armv7`. Used to
 * validate what CI registers; the check-in path takes the device's word for its
 * own arch and simply fails to find artifacts if it is nonsense.
 */
export const ARCH_PATTERN = /^[a-z0-9]+-[a-z0-9]+$/;

/** What the device may be told to do. Anything else fails device validation. */
export const ACTION_NONE = 'none';
export const ACTION_UPDATE = 'update';
export const ACTION_HOLD = 'hold';
export const ACTION_ROLLBACK = 'rollback';

/** Channels a device may ask for. `none` is the parking channel and is never served. */
export const CHANNEL_NONE = 'none';

/**
 * Artifact URL lifetime. Longer than the 5 minutes customer documents get
 * (R2Service.DOWNLOAD_URL_TTL_SECONDS) because these are ~9 MB binaries pulled
 * over what is often a mobile link, and a URL that expires mid-download turns
 * into a `download_failed` and a backoff.
 */
export const ARTIFACT_URL_TTL_SECONDS = 900;

/** R2 key prefix for release binaries. Same private bucket as everything else. */
export const RELEASE_KEY_PREFIX = 'releases/';

/**
 * How many distinct devices must pin the same version before its rollout is
 * halted fleet-wide.
 *
 * One device reporting a pin is a device with a problem. Three reporting the
 * same `blocked_version` is a bad release, and nobody is watching a dashboard
 * at 3am — which is the entire reason this is automatic.
 */
export const PIN_HALT_THRESHOLD = 3;

/** `log_tail` ceiling. The device caps its own at 4 KiB; this is the backstop. */
export const MAX_LOG_TAIL_BYTES = 64 * 1024;

/** `detail` is stored in a VARCHAR(500); the device already truncates to this. */
export const MAX_DETAIL_LENGTH = 500;

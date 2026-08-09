/**
 * The half of the install contract the *shell pipe* enforces.
 *
 * Everything here mirrors `print-client/docs/installer-endpoint.md` and its
 * reference implementation, `print-client/tools/fakebackend/installer.go`. The
 * published one-liner is
 *
 *   curl -fsSL -H 'X-Install-Key: <key>' https://api.printobd.com/installer.sh | sudo bash
 *
 * so every value below is load-bearing on a machine that is about to run what we
 * send it as root.
 */

/**
 * The route path, and the reason it is a shared constant rather than three
 * string literals.
 *
 * Three places have to agree on it: the controller, the `exclude` list on
 * `setGlobalPrefix` (the published URL has no `/api` in it), and the CSRF
 * exemption in common/csrf.ts. When two of those disagreed about a path once
 * before, every aamarPay callback was rejected in production — see
 * common/api-prefix.ts.
 */
export const INSTALLER_ROUTE_PATH = 'installer.sh';

/** `req.path` form of the same, for the CSRF exemption set. */
export const INSTALLER_REQUEST_PATH = `/${INSTALLER_ROUTE_PATH}`;

/**
 * Where CI published it (`print-client/.github/workflows/build.yml`, the
 * "Publish installer.sh" step). Same private bucket as release binaries, which
 * live under `releases/` — see devices/manifest.constants.ts.
 *
 * Serving from the bucket rather than vendoring the script into this repo is
 * deliberate: an installer fix ships by tagging the client repo, with no backend
 * deploy, and there is no hand-copied second copy to drift.
 */
export const INSTALLER_OBJECT_KEY = 'installer/installer.sh';

/**
 * How long a cached copy is served before a refresh is attempted.
 *
 * Short, because the whole point of `Cache-Control: no-store` on the response is
 * that a fixed installer reaches new machines immediately. A failed refresh
 * keeps serving the last good copy, so a low TTL costs a bucket GET a minute,
 * not availability.
 */
export const INSTALLER_CACHE_TTL_MS = 60_000;

/**
 * Failed-key budget per IP.
 *
 * Counts only *failures*, per the contract: a shop retyping a key on a flaky
 * connection must not be locked out while a brute-force attempt still is. A
 * successful download costs nothing against this budget.
 */
export const INSTALL_KEY_FAILURE_LIMIT = 10;
export const INSTALL_KEY_FAILURE_WINDOW_MS = 5 * 60_000;

/**
 * Ceiling on tracked IPs. The map is process-local and unbounded input decides
 * its keys, so it needs a wall: past this, the oldest windows are dropped. An
 * attacker with that many source addresses is not being stopped by a per-IP
 * counter anyway.
 */
export const INSTALL_KEY_TRACKED_IPS_MAX = 10_000;

/**
 * Refusal messages, and the reason they read like this.
 *
 * Every non-200 body is piped into `sudo bash` whenever the caller omits curl's
 * `-f`. These are rendered as `echo 'printo: <message>' >&2`, so they must
 * contain no single quote — the filter strips them as a backstop, but the fix
 * for a bad message is to write a better message here.
 */
export const INSTALL_KEY_REQUIRED_MESSAGE = 'install key required';
export const INSTALL_KEY_INVALID_MESSAGE = 'invalid install key';
export const INSTALLER_METHOD_MESSAGE = 'method not allowed';
export const INSTALLER_THROTTLED_MESSAGE =
  'too many requests, try again shortly';
export const INSTALLER_UNAVAILABLE_MESSAGE =
  'installer temporarily unavailable';

/** The only methods that mean anything here; anything else is a 405. */
export const INSTALLER_ALLOWED_METHODS = 'GET, HEAD';

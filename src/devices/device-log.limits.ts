import { withApiPrefix } from '../common/api-prefix';

/**
 * Shared between main.ts (which mounts the parser) and the log ingestion
 * handler/specs (which document the ceiling). Kept in its own file so main.ts
 * does not have to import the devices module just to read two constants, and so
 * the two can never drift apart.
 */

/**
 * Ceiling on a single log batch, matching the print client's own cap. A batch
 * over this is rejected with 413, which the client reads as "halve the batch
 * and retry immediately" rather than as a failure — see `ErrBatchTooLarge` in
 * internal/logspool. body-parser raises an http-errors 413 with `expose: true`,
 * which AllExceptionsFilter passes straight through.
 */
export const DEVICE_LOG_BODY_LIMIT = '1mb';

/**
 * Mount path for the oversized parser. Must carry the global prefix (#36) — a
 * bare '/devices/logs' matches nothing once setGlobalPrefix is in effect, and
 * the failure mode is silent: the route keeps working at the *default* limit
 * and only shows up as unexplained 413s under load.
 *
 * Express matches this as a path prefix on segment boundaries, so it covers the
 * trailing-slash form (`/api/devices/logs/`) the Go client actually sends,
 * without also swallowing a hypothetical `/api/devices/logs-archive`.
 */
export const DEVICE_LOG_PATH = withApiPrefix('/devices/logs');

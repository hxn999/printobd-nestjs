# Installer Module — API Contract

Route: `GET /installer.sh` (and `HEAD`) — **outside** the `/api` prefix, and outside the `docs/modules/*` request/response conventions used everywhere else in this API, for reasons that are load-bearing (see below).

Source: `src/installer/installer.controller.ts`, `installer-script.service.ts`, `installer-failure-throttle.service.ts`, `installer-script.filter.ts`, `install-key.ts`, `installer-refusal.ts`, `installer.constants.ts`.

This is the gated download a fresh shop machine starts from:

```
curl -fsSL -H 'X-Install-Key: <key>' https://api.printobd.com/installer.sh | sudo bash
```

## Why this route breaks every convention in this document

1. **No `/api` prefix.** `main.ts` explicitly excludes `installer.sh` from `setGlobalPrefix` — the published one-liner has no `/api` in it, and it's printed in READMEs and pasted into terminals outside our control.
2. **Every response body — success or failure — is valid shell.** The route is always piped into `sudo bash`, and people drop curl's `-f`. A JSON error body (what the rest of this API returns) would execute as a spray of `command not found` under bash, occasionally a destructive one. `InstallerScriptFilter` (`@UseFilters` on this controller only, replacing the global `AllExceptionsFilter`) renders **every** failure — including a bug elsewhere in this module — as:
   ```sh
   echo 'printo: <message>' >&2
   exit 1
   ```
3. **`@All`, not `@Get`.** An unmatched HTTP method must produce this route's own `405` (with an `Allow` header), not Nest's default JSON 404 — that JSON body would otherwise also run as shell.
4. **CSRF-exempt.** The CSRF middleware runs before routing and would answer a rejected non-GET with JSON — dangerous here for the same reason as point 2. There's also no cookie identity on this route for CSRF to protect in the first place.

## What the key does — and does not — gate

**The `X-Install-Key` gates the download and nothing else.** `installer.sh` itself contains no secrets — it's public client code. The key stops the URL from being casually handed around and scraped; that's its entire job. **Whether a device may actually join the fleet is decided later, at check-in** (`POST /api/devices/checkin`), by the backend account the installer logs in with. No part of fleet admission is built on this key.

## Auth — the install key

Presented via, checked in this order (first one present wins — a malformed `Authorization` header is reported as "wrong key," never silently falling through to a `?key=` that happens to be correct):

1. `X-Install-Key: <key>` header.
2. `Authorization: Bearer <key>` header (an `Authorization` header present but not a `Bearer` scheme, e.g. `Basic ...`, counts as an empty presented key — not a fall-through to the next source).
3. `?key=<key>` query string — checked **last** deliberately, since it lands in access logs (which scrub the `key` param — see the reference `installer-endpoint.md`).

Compared constant-time (`timingSafeEqual`) against `PRINTO_INSTALL_KEY`. **No key presented at all** is logged as a likely forgotten `-H` and is **not** counted against the failure-throttle budget (it reveals nothing to whoever sent it). **A wrong key** is throttled and logged (the presented value itself is never logged, anywhere).

## Request handling order (each check runs only if the previous passed)

1. **Method** — only `GET`/`HEAD` are meaningful; anything else is `405` **before** the key is even checked (a `POST` with a perfectly good key is still `405` — answering `401` there would send someone hunting a nonexistent key problem).
2. **Per-IP failure throttle** — see below.
3. **Key presence**, then **key correctness**.
4. **Script fetch** (from R2, cached — see below).

## Failure throttle

Per-source-IP budget, counting **only failed key attempts** — the global `ThrottlerGuard` (100/min, all routes) still applies underneath this and is not replaced by it:

| Constant | Value |
|---|---|
| `INSTALL_KEY_FAILURE_LIMIT` | 10 failures |
| `INSTALL_KEY_FAILURE_WINDOW_MS` | 5 minutes |
| `INSTALL_KEY_TRACKED_IPS_MAX` | 10,000 tracked IPs (oldest pruned past this) |

Counting only failures means a shop retyping a *correct* key repeatedly on a flaky connection is never locked out, while 10 *wrong* keys from one address in 5 minutes is treated as guessing. In-process and approximate (the API runs as a single container) — a distributed attacker gets more tries, but still bounded, and still far below what brute-forcing a install key needs.

## Script caching

The script's bytes are fetched from R2 (`INSTALLER_OBJECT_KEY = installer/installer.sh`) and cached in-process:

- **60-second TTL** (`INSTALLER_CACHE_TTL_MS`) — short, because `Cache-Control: no-store` on the response only matters if the *origin* also refreshes quickly; a fixed installer should reach new machines almost immediately.
- **Last-good fallback** — a failed R2 refresh keeps serving the previous cached copy rather than failing the request; the cache timestamp is *not* advanced, so the next request retries the fetch.
- **Single-flight** — concurrent requests during a cache miss share one in-flight R2 fetch rather than stampeding the bucket.
- **Preloaded at boot** (`onModuleInit`) so the first real request doesn't pay for the round trip; a boot-time preload failure is logged and swallowed — the API must still start when R2 is unreachable.

---

## `GET /installer.sh` (and `HEAD`)

### Request

No body. Auth via `X-Install-Key` header, `Authorization: Bearer`, or `?key=` query param (see above).

### Response — `200 OK`

Headers:

| Header | Value |
|---|---|
| `Content-Type` | `text/plain; charset=utf-8` |
| `Cache-Control` | `no-store` |
| `X-Content-Type-Options` | `nosniff` |
| `X-Printo-Installer-Sha256` | lowercase hex sha256 of the body, computed at serve time from the actual bytes (not a sidecar file that could disagree) |
| `ETag` | `"<same sha256>"` |
| `Content-Length` | byte length of the script |

Body: the raw shell script (omitted entirely on a `HEAD` request — same headers, `res.end()` with no body, deliberately not `res.send()` so Express doesn't try to recompute `Content-Length` from nothing).

### Error responses

Every failure below is rendered as `Content-Type: text/plain`, the same `Cache-Control`/`X-Content-Type-Options` headers, and a **two-line shell body**:

```sh
echo 'printo: <message>' >&2
exit 1
```

| Status | Message | Cause |
|---|---|---|
| `401` | `install key required` | No key presented in any of the three transports |
| `401` | `invalid install key` | Key presented but doesn't match (also covers a guard/pipe throwing `401`/`403` for any other reason) |
| `405` | `method not allowed` | Anything other than `GET`/`HEAD`. Carries `Allow: GET, HEAD`. Checked **before** the key. |
| `429` | `too many requests, try again shortly` | This IP has exceeded the failed-key throttle |
| `500` | `installer temporarily unavailable` | The R2 fetch failed and there was no cached copy to fall back to (or any other unexpected error — the underlying cause is logged server-side with a stack trace, never exposed to the caller) |

A message is guaranteed to contain no single quote (constants are written that way; a `sanitize()` backstop strips any that somehow appear) — the whole message is interpolated inside single quotes in the emitted `echo`.

### Summary table

| Method | Path | Guard | Success | Notes |
|---|---|---|---|---|
| GET | `/installer.sh` | `X-Install-Key` / bearer / `?key=` | `200` | Returns the script body |
| HEAD | `/installer.sh` | same | `200` | Same headers, no body |
| * (other) | `/installer.sh` | — | `405` | Checked before auth |

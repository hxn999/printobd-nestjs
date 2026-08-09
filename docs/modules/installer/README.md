# Installer module — `GET /installer.sh`

The gated download a fresh shop machine starts from. `src/installer/`.

```bash
curl -fsSL -H 'X-Install-Key: <key>' https://api.printobd.com/installer.sh | sudo bash
```

The bytes it serves are `installer.sh` from the print-client repo, published to
R2 by that repo's release workflow. The contract this implements lives with the
client, at `print-client/docs/installer-endpoint.md`; its reference
implementation is `print-client/tools/fakebackend/installer.go`, and the spec
suite in `installer_test.go` was ported here as
`src/installer/installer.controller.spec.ts` — the fake and the real endpoint
answer identically, so the device side can still be exercised without a backend.

> **The one rule that makes this module unusual.** Every byte this route emits —
> including its errors — ends up in a `sudo bash` pipe on a machine we do not
> control. That single fact explains the exception filter, the CSRF exemption,
> the `@All` route and half the tests. Read [Why every failure is
> shell](#why-every-failure-is-shell) before changing anything here.

---

## Files

| File | Role |
|---|---|
| `installer.controller.ts` | The route. Method → throttle → key → bytes, in that order. |
| `installer-script.service.ts` | Cached read of `installer/installer.sh` from R2, with TTL, single-flight and last-good fallback. |
| `installer-script.filter.ts` | Turns every failure into a harmless bash script. Bound with `@UseFilters()` on the controller. |
| `installer-refusal.ts` | `InstallerRefusal` — an `HttpException` carrying the exact sentence to echo. |
| `install-key.ts` | Key extraction from the three transports, `timingSafeEqual` comparison, client address. |
| `installer-failure-throttle.service.ts` | Per-IP budget for *failed* key attempts. |
| `installer.constants.ts` | Route path, object key, TTLs, limits, and the refusal vocabulary. |
| `installer.module.ts` | Registered in `AppModule`. Depends on nothing but R2 — no Prisma, no auth. |

## Request

`GET /installer.sh`, and `HEAD` for the same. **Outside the `/api` prefix.**

The key may arrive three ways. First one present wins, so a caller who sends a
bad header is told so rather than silently falling through to a query parameter
that happens to be right:

| Source | Notes |
|---|---|
| `X-Install-Key: <key>` | Preferred; stays out of access logs. |
| `Authorization: Bearer <key>` | For tooling that already speaks bearer. Present-but-not-bearer (e.g. `Basic`) is an empty key, not a fall-through. |
| `?key=<key>` | For pasting into a browser to eyeball the script. **Does** land in access logs. |

Compared against `PRINTO_INSTALL_KEY` with `crypto.timingSafeEqual`, length
guarded first — `timingSafeEqual` throws on mismatched lengths, and returning
early on length alone is fine because a key's length is not the secret. The
presented value is never logged.

## Response

200, the script byte for byte:

```
Content-Type: text/plain; charset=utf-8
Cache-Control: no-store
X-Content-Type-Options: nosniff
X-Printo-Installer-Sha256: <hex>
ETag: "<hex>"
Content-Length: <bytes>
```

`no-store` is load-bearing: with a long TTL a CDN keeps handing the old installer
to new machines for hours after a fix. `X-Printo-Installer-Sha256` lets an
operator verify a download without fetching it twice.

`HEAD` sends the identical headers and no body.

**Conditional requests**: Express answers an `If-None-Match` matching that ETag
with a bodiless 304. `curl` sends no such header, so the published one-liner
never triggers it, and an empty body piped into bash is a no-op. It is framework
behaviour rather than a decision, which is why there is a test pinning it.

### Failures

| Case | Status | Body |
|---|---|---|
| No key presented | 401 | `install key required` |
| Wrong key | 401 | `invalid install key` |
| Method other than GET/HEAD | 405 + `Allow: GET, HEAD` | `method not allowed` |
| Too many failed keys from this IP | 429 | `too many requests, try again shortly` |
| Script unreadable (R2 down, never cached) | 500 | `installer temporarily unavailable` |

Each is sent as, verbatim:

```bash
echo 'printo: <message>' >&2
exit 1
```

with the same `Content-Type`, `Cache-Control` and `nosniff` headers as a success.

## Why every failure is shell

The documented one-liner pipes into `sudo bash`. `curl -f` discards an error
body — but people drop the `-f`, and then whatever is in that body runs as root.
NestJS's default JSON error becomes a spray of `command not found`; two lines of
shell become a clear message and a clean exit.

Three things had to be arranged for that to hold, and each is easy to undo:

1. **`InstallerScriptFilter` is bound on the controller** with `@UseFilters()`,
   which takes the global `AllExceptionsFilter` — which always replies
   `.json(...)` — out of the path for this route. It is `@Catch()`-all on
   purpose: a bug inside this module must still degrade to shell.
2. **The route is `@All`, not `@Get`.** An unmatched method would otherwise be
   Nest's JSON 404 rather than the 405 the contract owes the caller.
3. **`/installer.sh` is in `CSRF_EXEMPT_PATHS`** (`src/common/csrf.ts`),
   unprefixed. `doubleCsrfProtection` runs as middleware *before* routing and
   answers a rejected non-GET with JSON, so without the exemption the 405 case
   above is a JSON body in a root shell. This is the subtlest of the three: every
   test in `installer.controller.spec.ts` would still pass without it, because a
   unit test does not mount the middleware. `test/smoke.e2e-spec.ts` covers it
   against a running container.

The filter discards the underlying exception's own message and picks from the
fixed vocabulary in `installer.constants.ts` — the caller is a shell pipe, never
a debugger. Messages must contain no single quote, so `echo '…'` stays
well-formed; the filter strips them as a backstop, but the fix for a bad message
is a better message.

## Where the bytes come from

CI publishes on every tag (`print-client/.github/workflows/build.yml`, the
*Publish installer.sh* step):

```
s3://$PRINTO_RELEASE_BUCKET/installer/installer.sh          # served by this route
s3://$PRINTO_RELEASE_BUCKET/installer/installer.sh.sha256
s3://$PRINTO_RELEASE_BUCKET/installer/<tag>/installer.sh    # archived, for rollback
```

`$PRINTO_RELEASE_BUCKET` **is this backend's `R2_BUCKET`.** One private bucket
holds both `releases/` (presigned by `CheckInService`) and `installer/`, so this
module reads it with the existing `getR2ObjectBuffer` from `src/r2/r2.client.ts`
— same credentials, no new configuration.

Serving from the bucket rather than vendoring the script into this repo is
deliberate: an installer fix ships by tagging the client repo, with no backend
deploy, and there is no hand-copied second copy to drift.

`InstallerScriptService` caches the bytes and a locally computed sha256 (not the
`.sha256` sidecar — two sources for one fact can disagree, and the fact that
matters is the bytes we are about to send):

| Behaviour | Value / rule |
|---|---|
| Cache TTL | 60s. A published fix reaches new machines within a minute. |
| Boot warm-up | `onModuleInit` prefetches; a failure is logged and swallowed, so R2 being down never stops the API from starting. |
| Single-flight | Concurrent callers share one in-flight fetch — a TTL lapse under load is not a stampede. |
| Refresh failure | Serve the **last good copy** and warn. A bucket blip degrades to a slightly stale installer, not to no installs. |
| Retry | The cache timestamp is not advanced on a failed refresh, so the next request retries rather than waiting out another TTL. |
| Never-cached failure | Propagates → 500 shell refusal. |

## Rate limiting

The app's global `ThrottlerGuard` (100/min) still applies. On top of it,
`InstallerFailureThrottleService` counts **only failed key attempts** per IP:
10 per 5-minute window, capped at 10,000 tracked addresses.

A guard cannot express "only failures" — it decides before the handler knows
whether the key was good — and the difference is the whole point: a shop on hotel
wifi retrying a *correct* key must still get its installer, while ten *wrong*
keys from one address is someone guessing. A missing key is not counted either;
that is a forgotten `-H`, not a guess.

It is in-process and approximate, the same assumption the `ThrottlerModule`'s
default storage already makes. If the API is ever scaled out, an attacker gets
the budget per instance — still bounded, still far below what brute-forcing a
32-character key needs.

## Configuration

| Variable | Notes |
|---|---|
| `PRINTO_INSTALL_KEY` | **Required at boot** — in `REQUIRED` in `src/config/env.validation.ts`, minimum 32 characters. The app does not start without it, so there is no state in which the installer is served unguarded. |
| `R2_BUCKET`, `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | Already required for everything else. No installer-specific bucket. |

Rotation is a value change plus a restart. Installed machines are unaffected:
they never call this endpoint again, because the updater downloads artifacts with
its own session, not the install key.

## What the key does *not* buy

**It gates the download and nothing else.** `installer.sh` contains no secrets —
it is public client code. The gate stops the URL being handed around and casually
scraped, and that is the whole of its job.

Whether a device may actually join the fleet is decided later, at check-in, by the
backend account the installer logs in with (`src/devices/check-in.service.ts`,
`DeviceIdentityService`). **Do not build fleet admission on this key**: it is
printed in setup instructions, typed into terminals, and shared across every shop.
`src/access-control.spec.ts` pins this — there is a case asserting the install key
opens neither `POST /api/devices/checkin` nor `POST /api/devices/releases`.

The key is also not a session: presenting a valid `accessToken` cookie instead of
the key is a 401, and that too is pinned.

## Request flow

```mermaid
flowchart TD
    C["curl -H 'X-Install-Key: …'<br/>| sudo bash"] --> MW

    subgraph MW["Express middleware, before routing"]
        HELMET["helmet"] --> CSRF{"doubleCsrfProtection"}
        CSRF -->|"/installer.sh is exempt"| ROUTE
        CSRF -->|"not exempt → 403 JSON"| DANGER["would be executed by bash"]
    end

    ROUTE["InstallerController.serve — @All"] --> M{"GET or HEAD?"}
    M -->|no| R405["405 + Allow: GET, HEAD"]
    M -->|yes| T{"IP over its failed-key budget?"}
    T -->|yes| R429["429"]
    T -->|no| K{"key presented?"}
    K -->|no| R401A["401 install key required<br/><i>not counted — a forgotten flag</i>"]
    K -->|yes| CMP{"timingSafeEqual"}
    CMP -->|no| R401B["401 invalid install key<br/>record failure"]
    CMP -->|yes| S["InstallerScriptService.get()"]

    S --> CACHE{"cached and fresh?"}
    CACHE -->|yes| OK
    CACHE -->|no| R2["getR2ObjectBuffer<br/>installer/installer.sh"]
    R2 -->|ok| OK["200 + bytes + sha256 header"]
    R2 -->|"fails, have a copy"| STALE["200 + last good copy"]
    R2 -->|"fails, never cached"| R500["500 installer temporarily unavailable"]

    R405 --> F
    R429 --> F
    R401A --> F
    R401B --> F
    R500 --> F
    F["InstallerScriptFilter<br/><b>two lines of bash: complain, exit 1</b>"]
```

## Tests

| Suite | Covers |
|---|---|
| `src/installer/installer.controller.spec.ts` | The ported contract suite: verbatim bytes and headers, all three key transports, every refusal as harmless shell, HEAD, 405 + `Allow`, 304, the failure-budget rules. It installs the **global** `AllExceptionsFilter`, so each refusal case is also an assertion that the scoped filter wins. |
| `src/installer/installer-script.service.spec.ts` | TTL, single-flight, last-good fallback, retry-not-backoff, boot tolerance. |
| `src/installer/installer-failure-throttle.service.spec.ts` | Budget, per-address isolation, window expiry, map ceiling. |
| `src/access-control.spec.ts` | The route's classification (`install-key`) and that the key opens nothing else. A new controller missing from the table fails this suite by design. |
| `test/smoke.e2e-spec.ts` | Against a running container: the unprefixed path, a shell 401, and the 405 that proves the CSRF exemption. |

## Operating it

Verify (`$K` = the configured key):

```bash
# served bytes match the repo copy — and the header agrees, without a second fetch
curl -fsSL -H "X-Install-Key: $K" https://api.printobd.com/installer.sh | sha256sum
curl -sSI  -H "X-Install-Key: $K" https://api.printobd.com/installer.sh | grep -i sha256

# THE check people skip: a bad key piped into bash without -f does nothing
curl -sSL -H 'X-Install-Key: wrong' https://api.printobd.com/installer.sh | bash
# expect: "printo: invalid install key", exit 1, nothing installed
```

| Symptom | Cause |
|---|---|
| `printo: installer temporarily unavailable` | `installer/installer.sh` is not in `R2_BUCKET`, or R2 is unreachable and nothing was ever cached. Most often: no tag has been cut since the release workflow was pointed at R2. |
| The app will not boot | `PRINTO_INSTALL_KEY` unset or under 32 characters. Intentional. |
| A JSON body from this route | The CSRF exemption or the `@UseFilters()` binding was dropped. Treat as urgent. |
| Served script is stale | Up to 60s of cache, or a failed refresh serving the last good copy — check for `installer.sh refresh failed` warnings. |

Rolling back a bad installer is a bucket operation, not a deploy: copy
`installer/<tag>/installer.sh` over `installer/installer.sh`. The endpoint picks
it up within the cache TTL.

Log lines worth alerting on: `installer.sh failed:` (5xx, ours) and a sustained
run of `installer.sh refused: wrong key` (someone guessing, or a rotation nobody
was told about). `installer.sh refreshed: <n> bytes sha256=…` is the normal
publish-observed line.

## See also

- `print-client/docs/installer-endpoint.md` — the contract, and the client-side rationale.
- `print-client/docs/INSTALL.md` — the operator's walkthrough, including publishing and verification.
- `print-client/docs/cicd.md` — how the bytes get into the bucket.
- `../../../src/devices/` — what happens *after* the installer runs: check-in, manifests, releases.

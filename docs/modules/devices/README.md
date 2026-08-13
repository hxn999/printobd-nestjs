# Devices module — `/api/devices/*`

Everything the unattended shop machines talk to, and everything that decides
what code they run. `src/devices/`.

> **The one rule.** `device_id` is a *reported attribute*, never a credential.
> It arrives in a request body, is derived on the device from `/etc/machine-id`,
> and anyone who can reach these routes can send any string they like. It never
> authenticates and never authorises — read
> [The one rule, in full](#the-one-rule-in-full) before adding anything that
> reads it.

---

## Files

| File | Role |
|---|---|
| `device.controller.ts` | The three routes devices poll: check-in, logs, update-result. `AuthGuard`, relaxed validation. |
| `release.controller.ts` | Register (CI) and promote (a person). No device ever calls these. |
| `check-in.service.ts` | The manifest: inventory, circuit breaker, the decision order, presigning. |
| `device-identity.service.ts` | Resolves `(authenticated printer, reported device_id)` → `Device`, and bounds what that answer may decide. |
| `device-log.service.ts` | Batch log ingest, dedupe, gap recording, the directive back. |
| `update-result.service.ts` | One update attempt's outcome, idempotent on `attempt_id`. |
| `release.service.ts` | Release immutability, arch-pair completeness, storage-key scoping, promotion. |
| `release-registry-token.guard.ts` | Constant-time bearer check for `RELEASE_REGISTRY_TOKEN`. |
| `manifest.constants.ts` | The half of the contract the *device* enforces — every constant mirrors a check in `updater/manifest.go#Validate`. |
| `device-log.limits.ts` | The 1 MB ceiling and its mount path, shared with `main.ts` so the two cannot drift. |
| `dto/` | Five DTOs, snake_case, matching what the Go binaries already marshal. |

## The one rule, in full

The tenant comes from the verified JWT — `Printer.connectedUserId`, exactly the
lookup `PrintOrderService.findPrinterOrders` already uses. `device_id` only ever
narrows *within* the printer the caller has already proven they are. The worst a
forged one achieves is filing logs under a sibling machine of the same shop.

What it is *for*, and nothing else can do it:

- log dedupe is keyed on `(device, source, seq)`;
- rollout bucketing is `sha256(device_id + version)[0] % 100`;
- the crash-loop circuit breaker counts *distinct devices*.

The unique is `(printerId, deviceId)`, **not global**. Cloned SD-card images
share an `/etc/machine-id` — a documented, observed hazard — and scoping the key
keeps that collision inside one shop's account instead of letting two unrelated
machines interleave their version state.

Registration is trust-on-first-use: there is no enrolment step, and the first
check-in creates the row. That is a deliberate trade for a fleet installed by a
shell script on machines nobody will revisit, and it is safe *precisely because
of the rule above*.

## Auth and CSRF

Devices use the same credential as everything else: `POST /api/auth/login` with
`{email, password}`, httpOnly JWT cookies, and a CSRF double-submit token.

**Check-in is not CSRF-exempt, and must not be.** It is cookie-authenticated, so
it is exactly the kind of route CSRF exists for. Every non-`GET` call a device
makes must carry `x-csrf-token` matching the `csrfToken` cookie.

There is a trap here that has already cost one debugging session:
`getSessionIdentifier` binds the token to the caller's session identity
(`src/common/csrf.ts`), so **a token minted before login is bound to the empty
identity and is dead the instant `/api/auth/login` establishes the session.** A
client must re-`GET /api/csrf-token` *after* logging in. `updater/session.go` in
print-client is the reference: it sets the header on every unsafe method and
treats a 403 as "refetch the token and retry once".

That identity is the `sid` cookie, which is minted at login and then **stable
for the life of the session** — it does not change when the access token
expires or is refreshed. It used to be `accessToken` itself, and that was a
bug, not a detail: the access-token cookie expires on its own after 15 minutes,
so a long-running client's CSRF token died on a timer with no request involved,
and `POST /api/auth/refresh` — the call that would have fixed it — was itself
answered 403. A device that idled between jobs lost its session and could not
get it back. See `docs/api/auth/clients.md` for what a client must do now.

| Route | CSRF | Why |
|---|---|---|
| `POST /api/devices/checkin` | **Required** | Cookie-authenticated. |
| `POST /api/devices/logs` | **Required** | Cookie-authenticated. |
| `POST /api/devices/update-result` | **Required** | Cookie-authenticated. |
| `POST /api/devices/releases` | Exempt | Bearer token, no cookies — no ambient credential for a cross-site request to ride on. |
| `PATCH /api/devices/releases/:version` | **Required** | Cookie-authenticated. An admin visiting a hostile page must not ship to the fleet by accident. |

### Relaxed validation, deliberately

These handlers set `forbidNonWhitelisted: false` where the rest of the API sets
it globally. A device runs a Go binary that ships on its own schedule to
machines that are expensive to reach, so a newer client adding a field to its
payload must not start getting 400s from an older backend. The relaxation is
one-way: unknown keys are dropped by `whitelist`, never forwarded to Prisma.

## `POST /api/devices/checkin`

The only endpoint devices poll, and the fleet heartbeat — a device unseen for
more than twice its `check_interval_s` is offline, and that is worth alerting on
whether or not an update is pending. Answers `200` with a manifest.

Every check-in writes the inventory first, before any decision: arch, channel,
both versions, client state, active order, installed versions, pending-confirm,
pin, uptime, free disk, `lastCheckInAt`. **This is the answer to the first
question anyone asks when a machine misbehaves — a question that had no answer
at all before this endpoint existed.**

| `action` | Device behaviour |
|---|---|
| `none` | Up to date. Sleeps `check_interval_s`. `target` is null. |
| `update` | Applies `target` once its own gates pass. |
| `hold` | Does nothing this cycle. Per-device, via `Device.held` — used to quarantine one machine or while a rollout decision is in flight. |
| `rollback` | `target.version` is an **older** version the device already has. The only action allowed to move a device backwards. |

### The decision order

`check-in.service.ts#decide`, in the order the checks have to happen. Every
early exit is a device that keeps printing on the version it already has.

```mermaid
flowchart TD
  A[record inventory] --> B{pin reported?}
  B -- yes --> C[circuit breaker: 3 distinct devices halts the rollout]
  B -- no --> D
  C --> D{Device.held?}
  D -- yes --> H[action: hold]
  D -- no --> E{FleetControl.killSwitch?}
  E -- yes --> N[action: none]
  E -- no --> F{FleetControl.rollbackTo?}
  F -- yes --> G{already in installed_versions?}
  G -- no --> N
  G -- yes --> R[action: rollback]
  F -- no --> I{pending_confirm?}
  I -- yes --> N
  I -- no --> J{channel is none or empty?}
  J -- yes --> N
  J -- no --> K[newest release in channel]
  K --> L{allowlisted, or in rollout bucket?}
  L -- no --> N
  L -- yes --> M{already running it, or pinned?}
  M -- yes --> N
  M -- no --> U[action: update]
```

Two of those deserve their reasons stated:

- **`pending_confirm` blocks everything.** Chaining an update onto a base that
  has not proven itself destroys the only version the device could fall back to,
  which turns one bad release into an unrecoverable machine.
- **`rollbackTo` is checked before the update path**, so the undo button wins
  over whatever the channel would otherwise offer — and only a version already
  in `installed_versions` qualifies. Sending a machine to *download* an old
  build is a download, not an undo, and defeats the point of keeping versions on
  disk.

`server_time` is not decoration. These are Pi-class machines, most without a
real-time clock, so one that boots without a network can believe it is 1970. The
updater compares it against its own clock and ignores `update_window` entirely
if they disagree by more than five minutes.

### Artifacts

`target.artifacts` always contains **both** `client` and `updater`, even when
only one changed — the updater compares its own bytes against the manifest to
decide whether it must restart itself, and a half-populated map fails validation
on the device. A release with an incomplete pair for the requested arch yields
`action: none` and a server-side warning, not a 500: a failed check-in is a
no-op on the device anyway.

URLs are presigned against R2 for 15 minutes (`ARTIFACT_URL_TTL_SECONDS`),
longer than the 5 minutes customer documents get, because these are ~9 MB
binaries pulled over what is often a mobile link.

**They are absolute, and that is a security boundary.** The updater fetches an
absolute URL with no cookies and no headers at all; a URL beginning with `/` is
fetched from `PRINTO_API` *with the session attached*. Handing a CDN the session
cookie would deposit a live credential in a third party's access logs.

### Rollout bucketing

```
sha256(device_id + version)[0] % 100 < rollout_percent
```

Deterministic is the requirement, not uniformity: a device stays on the same
side of the line as the percentage rises, so 10 → 50 adds machines rather than
reshuffling which ones are exposed. Keeping it server-side is the point — the
rollout percentage is the knob you reach for at 3am, and it has to move without
deploying anything to a device. `deviceAllowlist` bypasses it entirely.

### The circuit breaker

A device that rolled *itself* back reports `pin.blocked_version`. When
`PIN_HALT_THRESHOLD` (3) **distinct devices** pin the same version, its channel
is parked to `none` and `rolloutPercent` zeroed, automatically. One device
reporting a pin is a device with a problem; three is a bad release, and nobody
is watching a dashboard at 3am.

Parking the channel stops the version being offered to anyone new **without
touching the devices already running it** — moving those back is what
`FleetControl.rollbackTo` is for, and it stays a human decision.

## `POST /api/devices/logs`

Batch ingest. Answers `200` with `{accepted}` plus optional `level`,
`flush_interval_s`, `max_batch` overrides — a way to turn the volume up on one
misbehaving machine for an hour, not configuration.

Duplicates are expected, not exceptional: the device holds records until
acknowledged and re-sends anything it is unsure about. `skipDuplicates` against
the `(device, source, seq)` unique is the entire dedupe mechanism, and **a fully
replayed batch must still answer 200** — a non-2xx would make the device back
off and retry the same duplicates more slowly, forever.

The 1 MB ceiling is enforced by a dedicated body parser mounted in `main.ts`,
not in the handler: an oversized batch has to be rejected before it is buffered.
The resulting `413` is an instruction the client reads as "halve the batch and
retry immediately", not a failure.

`dropped > 0` writes one `DeviceLogGap` against the batch's sequence range, so a
reader can see *where* the hole is rather than only that one exists.

## `POST /api/devices/update-result`

`204`, and **idempotent on `(device, attempt_id, component)`** — an upsert, not
a create. The device queues these on disk and retries until acknowledged, so the
same attempt arriving twice is the normal case; a 409 or a duplicate row would
both be wrong. The outcome of a failed update is the single most valuable thing
this system produces and the most likely to be lost to a flaky mobile link.

| Group | `result` values | Server behaviour |
|---|---|---|
| Succeeded | `success` | Recorded. |
| Fetch failed | `download_failed`, `checksum_failed`, `signature_failed`, `insufficient_disk` | Warned. |
| Rejected before swapping | `smoke_failed`, `stop_timeout` | Warned. The *good* failures — the device refused and is still on the old version. |
| Failed while swapping | `swap_failed`, `start_failed` | **Logged at error.** Worth paging on. |
| Reverted | `crash_loop_rollback`, `rolled_back` | Warned. |
| Declined, not a failure | `deferred_busy`, `deferred_window` | Silent. A machine mid-order declining to update is the system working. |

`detail` is truncated to 500 chars; `log_tail` is capped at 64 KiB (the device
caps its own at 4 KiB).

## `POST` and `PATCH /api/devices/releases`

Two routes, two credentials, on purpose.

| Route | Guard | Credential |
|---|---|---|
| `POST /api/devices/releases` (register) | `ReleaseRegistryTokenGuard` | `RELEASE_REGISTRY_TOKEN` — CI's, every build |
| `PATCH /api/devices/releases/:version` (promote) | `AuthGuard` + `RequirePermissionGuard('RELEASE_WRITE')` | A logged-in operator's session |

Splitting them is the whole point: CI can add a release that no device will ever
see, but it cannot ship anything to the fleet. Building a release and deciding
to deploy it are different decisions made by different people at different
times. See [`PRINTO_RELEASE_TOKEN.md`](./PRINTO_RELEASE_TOKEN.md).

Registration **always lands in `channel: "none"`**, whatever the body asked for.
Three invariants are enforced at registration rather than at check-in, so a
violation is a failed CI step instead of a silent fleet-wide no-op:

1. **Immutability** — re-registering a version with different digests is a
   `409`. Silently accepting a mutated release would mean two devices on the
   "same" version run different code, which makes every subsequent bug report
   meaningless. Re-registering the *identical* release is fine; CI reruns
   happen, and failing them teaches people to force.
2. **Complete arch pairs** — `client` and `updater` for every arch named.
3. **Scoped storage keys** — every key must start with `releases/` and contain
   no `..`. This route takes an object key and later mints a presigned URL for
   it, so without this a valid CI token could hand out a download URL for any
   object in the bucket, **including every customer's uploaded documents.** That
   is the one genuinely dangerous thing about this route.

The `signature` is passed through verbatim from what CI registered, never
computed here. The private key lives only in the CI secret store — which is what
makes it worth doing: a compromised backend can withhold or downgrade a release,
but it cannot mint one.

## Models

Migration `20260809000000_device_fleet`. `prisma/seed.ts` creates the
`FleetControl` row (id 1) and the `RELEASE_*` permissions.

| Model | Role |
|---|---|
| `Device` | One machine. Unique `(printerId, deviceId)`. Holds the reported inventory, `held`, and `lastCheckInAt`. |
| `DeviceLogEvent` | One log line. Unique `(deviceRowId, source, seq)`; `@@index([level, receivedAt])` exists so a retention sweep is cheap to add. |
| `DeviceLogGap` | A recorded hole in a device's log sequence. |
| `Release` | A registered build: channel, `rolloutPercent`, `deviceAllowlist`, signature. `version` is the PK. |
| `ReleaseArtifact` | One `(component, arch)` binary: digest, size, storage key. |
| `DeviceUpdateResult` | One update attempt. Unique `(deviceRowId, attemptId, component)`. |
| `FleetControl` | Singleton: kill switch, `minSupportedClient`, `checkIntervalS`, `rollbackTo`, update window. |

## Configuration

| Variable | Notes |
|---|---|
| `RELEASE_REGISTRY_TOKEN` | **Required at boot** — in `REQUIRED` in `src/config/env.validation.ts`. A container without it refuses to start rather than serving an unprotected registry. See [`PRINTO_RELEASE_TOKEN.md`](./PRINTO_RELEASE_TOKEN.md). |
| `R2_BUCKET`, `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | Already required for everything else. Release binaries share the private bucket under `releases/`. |

Runtime knobs live in the `FleetControl` row, not the environment, because they
have to change without a deploy.

## What this module does *not* buy

- **The fleet read API is minimal.** `GET /api/devices/releases` and
  `GET /api/devices` exist now, both on `RELEASE_READ`, and they are what the
  dashboard's release table and device-allowlist picker are built on. They are
  flat paginated lists and nothing more: no filtering, no search, no
  aggregate "how is this rollout going" view, and no per-device history —
  `DeviceUpdateResult` and `DeviceLogEvent` are still SQL-only.
- **No per-device credentials.** `Authorization: Device <token>` is designed for
  but not built; `Device` is where it would hang, and the composite key is
  already the right shape. Note what the account password currently buys someone
  who reads `/opt/printo/.env`: the ability to *ask* for a manifest. It does not
  let them serve one.
- **No log dashboard, no retention sweep.** Rows accumulate indefinitely.
- **No `min_supported_client` enforcement.** The value is stored and passed
  through; nothing acts on it.
- **No update-window UI.** Served from `FleetControl`, settable only by SQL.
- **No claim/release.** Confirmed unneeded — one printer account maps to exactly
  one machine by construction. If that ever changes, it needs revisiting from
  scratch; there is no partial version of it.

## Bricking primitives

Three fields can take the whole fleet down and deserve an explicit confirmation
step in front of whatever eventually sets them:

- `killSwitch` stops every device updating. Useful; also permanent if you forget
  it is set.
- `minSupportedClient` will strand any device that cannot reach the minimum.
- `rollbackTo` moves devices backwards — exactly what you want during an
  incident and exactly what you do not want by accident.

The device already refuses any `update` that would move it below its current
confirmed version, so `rollback` is the only backwards path and it is explicit.

## Tests

| Suite | Covers |
|---|---|
| `check-in.service.spec.ts` | Decision order, rollout bucketing, circuit breaker, presigning, the unseeded-`FleetControl` fallback. |
| `release.service.spec.ts` | Immutability and the 409, arch-pair completeness, storage-key scoping, promotion, and the release list (BigInt artifact size, `releasedAt desc` ordering). |
| `device-inventory.service.spec.ts` | The fleet list: BigInt disk conversion, null disk staying null, `deviceId` being the field an allowlist is made of, and the absence of any tenant `where`. |
| `update-result.service.spec.ts` | Idempotency on `attempt_id`, truncation, the alarming/declined split. |
| `device-log.service.spec.ts` | Dedupe, gap recording, replayed-batch-still-200. |
| `device-identity.service.spec.ts` | Trust-on-first-use creation, composite scoping, empty `device_id`. |
| `src/access-control.spec.ts` | That the install key opens neither `POST /api/devices/checkin` nor `POST /api/devices/releases`. |

## See also

- `docs/modules/devices/PRINTO_RELEASE_TOKEN.md` — CI's credential, in detail.
- `docs/modules/installer/README.md` — how a machine gets its first bytes, and
  the sibling `PRINTO_INSTALL_KEY`.
- `docs/PERMISSIONS.md` — the `RELEASE_*` codes and how they are seeded.
- `print-client/docs/update-api.md` — the contract this module was built to,
  from the device's side.
- `print-client/docs/logging-api.md` — the log shipping contract.
- `print-client/updater/manifest.go` — the device-side validator every constant
  in `manifest.constants.ts` mirrors.

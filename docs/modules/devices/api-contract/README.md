# Devices Module — API Contract

Base paths: `/api/devices` and `/api/devices/releases` (`API_PREFIX` = `api`).

Source: `src/devices/device.controller.ts`, `src/devices/release.controller.ts`, and their services.

This module serves the fleet of unattended print-client machines (two Go binaries, `client` and `updater`, per `print-client` repo) plus the release-management routes CI and a human use to ship new builds to them. It's split into two credential domains — see the table below — and its request bodies are all `snake_case`, deliberately mirroring the Go structs they're unmarshalled into.

## Auth & guards, by route

| Route | Guard | Who calls it |
|---|---|---|
| `POST /devices/checkin` | `AuthGuard` (cookie JWT, printer account) | The print client's `updater` binary, polling |
| `POST /devices/logs` | `AuthGuard` | The print client, shipping spooled logs |
| `POST /devices/update-result` | `AuthGuard` | The print client's `updater`, reporting an update outcome |
| `POST /devices/releases` | `ReleaseRegistryTokenGuard` (bearer token) | CI, on every build |
| `PATCH /devices/releases/:version` | `AuthGuard` + `RequirePermissionGuard` (`RELEASE_WRITE`) | A human, deciding what ships |
| `GET /devices/releases` | `AuthGuard` + `RequirePermissionGuard` (`RELEASE_READ`) | The dashboard's release table |
| `GET /devices` | `AuthGuard` + `RequirePermissionGuard` (`RELEASE_READ`) | The dashboard's device-allowlist picker |

The three `/devices/*` device routes authenticate with the **same session cookie + CSRF as every browser route** — the machine logs in with the printer account's credentials and holds a normal session; no separate device credential exists today. `deviceId` in every request body is a **reported attribute, never a credential**: it's derived on the device from `/etc/machine-id`, arrives in plaintext, and anyone who can reach these routes (i.e. anyone holding that printer account's session) can send any string. It only ever narrows *within* the already-authenticated printer — the DB unique is `(printerId, deviceId)`, not global, specifically so a cloned SD-card image colliding with another device stays inside one account.

`POST /devices/releases` and `PATCH /devices/releases/:version` deliberately use **two different credentials** — a shared bearer token (`RELEASE_REGISTRY_TOKEN`, constant-time compared) for CI's automated registration, and RBAC (`RELEASE_WRITE`) for the human decision to actually ship a build to machines. CI's token cannot satisfy `RELEASE_WRITE`; that separation is the entire point of having two routes instead of one.

## Validation policy — deliberately relaxed, and only here

Every route in this module (except `PATCH /releases/:version`, which uses the global strict pipe) runs with:

```ts
new ValidationPipe({ whitelist: true, forbidNonWhitelisted: false, transform: true })
```

Unknown fields are **dropped silently**, never rejected with `400`. This is the one place in the API where that's true, because the caller is a Go binary that ships to unattended machines on its own release schedule — a newer client build adding a field must not start getting `400`s from an older backend that doesn't know about it yet. `whitelist: true` still means an unknown field never reaches Prisma.

CSRF still applies to the cookie-authenticated device routes (they're not in the exemption list) — the device's HTTP client must fetch and echo a CSRF token exactly like a browser would. `POST /devices/releases` **is** CSRF-exempt (bearer-token auth, no cookie to protect); `PATCH /devices/releases/:version` is **not** — it's cookie-authenticated and exactly the kind of route CSRF exists for.

---

## `POST /api/devices/checkin`

The only endpoint devices poll, and the fleet heartbeat — every field is recorded on every call, whether or not an update is offered, because "when did we last hear from this machine" is itself the answer to the first question anyone asks when one misbehaves.

**Guard:** `AuthGuard`

### Request body — `CheckInDto`

| Field | Type | Required | Notes |
|---|---|---|---|
| `device_id` | `string` | yes | max 255 chars |
| `arch` | `string` | no | max 64 chars, e.g. `linux-arm64` |
| `channel` | `string` | no | max 32 chars — the update channel this device asks for |
| `updater_version` | `string` | no | max 64 chars |
| `client_version` | `string` | no | max 64 chars |
| `client_state` | `string` | no | max 32 chars — `starting \| idle \| busy \| attention \| draining \| down \| unknown` |
| `active_order_id` | `number \| null` | no | — |
| `installed_versions` | `string[]` | no | max 50 entries, each max 64 chars |
| `pending_confirm` | `boolean` | no | true while the currently-installed version hasn't proven itself healthy yet |
| `pin` | `{ blocked_version: string (max 64), reason?: string (max 255) }` | no | present only when the device rolled *itself* back |
| `uptime_s` | `number` | no | min `0` |
| `disk_free_bytes` | `number` | no | min `0` |

```json
{
  "device_id": "a1b2c3...",
  "arch": "linux-arm64",
  "channel": "stable",
  "client_version": "1.4.2",
  "updater_version": "1.4.2",
  "client_state": "idle",
  "installed_versions": ["1.4.1", "1.4.2"],
  "pending_confirm": false,
  "uptime_s": 3600,
  "disk_free_bytes": 2000000000
}
```

### Decision order (what determines the response)

1. `dto.pin` present → run the circuit breaker: if **3 or more distinct devices** (`PIN_HALT_THRESHOLD`) have pinned the same `blocked_version`, that release's channel is force-parked to `none` fleet-wide (machines already on it are untouched — only new offers stop).
2. Device is `held` (quarantined by an operator) → respond `hold`, distinct from `none` ("you're up to date") — both are no-ops on the device, but the device logs which one it got.
3. `FleetControl.killSwitch` is on → respond `none` (nothing offered, fleet-wide).
4. `FleetControl.rollbackTo` is set **and** the device already has that version in `installed_versions` → respond `rollback` (never a version the device doesn't already have on disk — that would be a download, not an undo).
5. `dto.pending_confirm: true` → respond `none` (never chain an update onto an unproven base — it would destroy the only fallback the device has).
6. No `channel`, or `channel: "none"` → respond `none`.
7. Otherwise, the latest release on that channel is picked, filtered by the device's presence on the `deviceAllowlist` **or** a deterministic sha256-bucketed rollout-percentage check (`rolloutPercent`) — same version, target percentage rising only ever *adds* devices, never reshuffles who's in.
8. If the candidate equals the device's already-running version, or equals its own pinned (self-rolled-back) version → respond `none`.
9. Otherwise → respond `update`, with a presigned per-artifact download URL (900s TTL).

### Response — `200 OK` — `Manifest`

```json
{
  "action": "update",
  "server_time": "2026-08-11T12:00:00.000Z",
  "check_interval_s": 900,
  "kill_switch": false,
  "min_supported_client": "1.0.0",
  "update_window": null,
  "target": {
    "version": "1.4.3",
    "channel": "stable",
    "released_at": "2026-08-10T00:00:00.000Z",
    "artifacts": {
      "client": { "name": "client-linux-arm64", "sha256": "...", "size": 9000000, "url": "https://...presigned..." },
      "updater": { "name": "updater-linux-arm64", "sha256": "...", "size": 4000000, "url": "https://...presigned..." }
    },
    "signature": { "alg": "ed25519", "key_id": "k1", "value": "..." }
  }
}
```

`action` is one of `none | update | hold | rollback`. `target` is `null` whenever `action` is `none` or `hold`. This route **must answer `200`** to be acted on by the device — every non-`200`/error is a strict no-op on the device's disk, by design, so a backend outage can never stop a machine from printing.

### Errors

| Status | Cause |
|---|---|
| `400` | `device_id` missing, or a whitelisted field fails its own constraint |
| `401` | Missing/invalid access token, or CSRF check failed |
| `404` | No printer connected to the caller's account; `device_id` blank after trim |

---

## `POST /api/devices/logs`

Batched log shipping from the device's on-disk spool.

**Guard:** `AuthGuard`
**Rate limit:** `60` requests / `60s` (`@Throttle`)
**Body size:** governed by a dedicated 1 MB parser (`DEVICE_LOG_BODY_LIMIT`, mounted in `main.ts` ahead of the default 100kb limiter) — an oversized batch is rejected with `413` before it's even buffered, since the device batches up to 1 MB per flush and treats `413` as "halve the batch and retry."

### Request body — `DeviceLogBatchDto`

| Field | Type | Required | Notes |
|---|---|---|---|
| `device_id` | `string` | yes | max 255 chars |
| `source` | `string` | yes | max 32 chars — `"client"` or `"updater"`, each keeps its own sequence |
| `dropped` | `number` | no | how many records the device's own spool overflowed and discarded since the last batch |
| `events` | `DeviceLogEventDto[]` | no | max 5000 entries (the 1 MB body limit is the real bound; the device's own default batch is 200) |

`DeviceLogEventDto`:

| Field | Type | Required | Notes |
|---|---|---|---|
| `seq` | `number` | yes | monotonic per `(device, source)` — the dedupe key |
| `ts_ms` | `number` | yes | device clock, unix ms (often wrong — these machines often lack an RTC) |
| `level` | `string` | yes | max 16 chars, free string (vocabulary defined by the Go binary) |
| `component` | `string` | yes | max 64 chars |
| `event` | `string` | no | max 64 chars |
| `order_id` | `number \| null` | no | — |
| `message` | `string` | yes | max 4096 chars at the DTO layer; truncated again to 200 chars (the DB column width) rather than rejected |
| `version` | `string` | no | max 64 chars |

```json
{
  "device_id": "a1b2c3...",
  "source": "client",
  "dropped": 0,
  "events": [
    { "seq": 101, "ts_ms": 1754899200000, "level": "INFO", "component": "printer", "message": "job started" }
  ]
}
```

### Behavior notes

- Deduplicated by the `(deviceRowId, source, seq)` unique via `skipDuplicates: true` — a fully replayed batch (normal on a flaky link, since the device holds records until acknowledged) still answers `200` with `accepted: 0`, never a non-2xx that would make the device back off and retry the same duplicates forever.
- A nonzero `dropped` writes an explicit `DeviceLogGap` marker (with the batch's seq range), rather than a counter — so a reader can see *where* the hole is.

### Response — `200 OK` — `LogDirective`

```json
{ "accepted": 1 }
```

`level`, `flush_interval_s`, and `max_batch` may also appear (currently never set by the server — reserved for pushing a temporary verbosity/batch-size override to one misbehaving machine without shipping a binary).

### Errors

| Status | Cause |
|---|---|
| `400` | `device_id`/`source` missing, or an event fails its own constraint |
| `401` | Missing/invalid access token, or CSRF check failed |
| `404` | No printer connected to the caller's account |
| `413` | Batch exceeds the 1 MB body limit |

---

## `POST /api/devices/update-result`

The outcome of one update attempt — the single most valuable signal this system produces, and the one most likely lost to a flaky mobile link, so the device queues and retries these until acknowledged.

**Guard:** `AuthGuard`

### Request body — `UpdateResultDto`

| Field | Type | Required | Notes |
|---|---|---|---|
| `device_id` | `string` | yes | max 255 chars |
| `attempt_id` | `string` | yes | max 64 chars — random hex, stable across retries of the *same* attempt; the idempotency key |
| `component` | `string` | yes | max 32 chars — `"client"` or `"updater"` |
| `from_version` | `string` | no | max 64 chars |
| `to_version` | `string` | no | max 64 chars |
| `result` | `string` | yes | max 64 chars — `success \| download_failed \| checksum_failed \| signature_failed \| insufficient_disk \| smoke_failed \| stop_timeout \| swap_failed \| start_failed \| crash_loop_rollback \| rolled_back \| deferred_busy \| deferred_window` |
| `detail` | `string` | no | max 4096 chars at the DTO layer; truncated to 500 chars (`MAX_DETAIL_LENGTH`) on write |
| `started_at` | ISO date string | yes | — |
| `finished_at` | ISO date string | yes | — |
| `log_tail` | `string` | no | max 64 KiB (`MAX_LOG_TAIL_BYTES`) — the device caps its own at 4 KiB |

```json
{
  "device_id": "a1b2c3...",
  "attempt_id": "9f8e7d6c5b4a",
  "component": "client",
  "from_version": "1.4.2",
  "to_version": "1.4.3",
  "result": "success",
  "started_at": "2026-08-11T12:00:00.000Z",
  "finished_at": "2026-08-11T12:02:00.000Z"
}
```

### Behavior notes

- **Idempotent upsert** keyed on `(deviceRowId, attemptId, component)` — a re-sent attempt overwrites, never duplicates.
- `swap_failed`/`start_failed` are logged at `error` (the device swapped binaries and couldn't get back to a working state — page-worthy). `deferred_busy`/`deferred_window` are **not** failures at all — a machine mid-order correctly declining to update — and are never logged as warnings. Everything else non-`success` logs at `warn`.

### Response — `204 No Content`

### Errors

| Status | Cause |
|---|---|
| `400` | A required field missing, or a whitelisted field fails its own constraint |
| `401` | Missing/invalid access token, or CSRF check failed |
| `404` | No printer connected to the caller's account |

---

## `POST /api/devices/releases`

Register a build. Called only by CI, never by a device or an operator. Always lands in the parking channel (`none`) — invisible to every device until a human promotes it.

**Guard:** `ReleaseRegistryTokenGuard` — `Authorization: Bearer <RELEASE_REGISTRY_TOKEN>`, constant-time compared.
**CSRF:** exempt (bearer-token auth, no cookie involved).
**Validation:** global strict `ValidationPipe` (`forbidNonWhitelisted: true`).

### Request body — `RegisterReleaseDto`

| Field | Type | Required | Constraints |
|---|---|---|---|
| `version` | `string` | yes | matches `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` — becomes a directory name on the device, hence the closed character set |
| `git_sha` | `string` | yes | max 64 chars |
| `channel` | `string` | no | **accepted and silently ignored** — registration always lands in `none` regardless of what's sent |
| `artifacts` | `ReleaseArtifactDto[]` | yes | non-empty, max 32 entries |
| `signature` | `{ alg, key_id, value }` | no | legacy release-wide signature, stored but never preferred over a per-arch one |
| `signatures` | `ReleaseArchSignatureDto[]` | no | max 16 entries — detached ed25519 signatures, one per architecture |

`ReleaseArtifactDto`:

| Field | Type | Required | Constraints |
|---|---|---|---|
| `component` | `string` | yes | max 32 chars — `"client"` or `"updater"` |
| `arch` | `string` | yes | matches `^[a-z0-9]+-[a-z0-9]+$`, e.g. `linux-arm64` |
| `sha256` | `string` | yes | exactly 64 lowercase hex chars |
| `size` | `number` | yes | `1` to 200 MiB (`MAX_ARTIFACT_BYTES`) |
| `storage_key` | `string` | yes | max 512 chars; **must** start with `releases/` and contain no `..` |

```json
{
  "version": "1.4.3",
  "git_sha": "abc123def456",
  "artifacts": [
    { "component": "client", "arch": "linux-arm64", "sha256": "aa...64hex", "size": 9000000, "storage_key": "releases/1.4.3/client-linux-arm64" },
    { "component": "updater", "arch": "linux-arm64", "sha256": "bb...64hex", "size": 4000000, "storage_key": "releases/1.4.3/updater-linux-arm64" }
  ],
  "signatures": [
    { "arch": "linux-arm64", "alg": "ed25519", "key_id": "k1", "value": "..." }
  ]
}
```

### Validation sequence

1. Every architecture named must have **both** `client` and `updater` artifacts (they ship as a matched pair — the updater compares its own bytes against the manifest) → `400` naming the missing component/arch.
2. Every `storage_key` must be scoped under `releases/` with no `..` — this is the one genuinely dangerous input on this route, since it's later handed a presigned URL; without the check, a valid CI token could mint a download URL for **any** object in the shared bucket, including customer uploads → `400`.
3. Any `signatures` entry must name an architecture this release actually ships, and no architecture may be signed twice → `400`.
4. If `version` already exists: re-registering with **identical** artifacts and signatures is a no-op (`created: false`, not an error — CI reruns happen); registering with **different** artifacts or signatures → `409` (a release is immutable once registered).

### Response

`201 Created` (new registration) or `200`-shaped body with `created: false` (idempotent re-registration — note the route always returns HTTP `201` per `@HttpCode`, the `created` flag in the body is what distinguishes the two):

```json
{ "version": "1.4.3", "channel": "none", "created": true }
```

### Errors

| Status | Cause |
|---|---|
| `400` | Validation failure; incomplete arch pair; unscoped/traversal `storage_key`; signature for an unshipped or duplicate arch |
| `401` | Missing/invalid/malformed bearer token |
| `409` | Version already registered with different artifacts or signatures |

---

## `PATCH /api/devices/releases/:version`

Promote (or park) a release — the human act of deciding what the fleet runs next.

**Permission:** `RELEASE_WRITE` (via `AuthGuard` + `RequirePermissionGuard`)
**CSRF:** applies (cookie-authenticated) — deliberately, since this is the exact kind of state-changing, credential-riding action CSRF exists to stop.

### Path params

| Param | Type |
|---|---|
| `version` | string — must already be registered |

### Request body — `PromoteReleaseDto`

| Field | Type | Required | Constraints |
|---|---|---|---|
| `channel` | `string` | no | max 32 chars — e.g. `"beta"`, `"stable"`; setting it to `"none"` is the manual equivalent of the circuit breaker, stopping new offers without touching machines already on it |
| `rollout_percent` | `number` | no | `0`–`100` — devices are deterministically bucketed, so raising this only ever *adds* machines |
| `device_allowlist` | `string[]` | no | max 500 entries, each max 255 chars — devices that get the release regardless of percentage, for watching one machine through a full update first |

Every field is independently optional — send only what you're changing; omitted fields are left untouched.

```json
{ "channel": "stable", "rollout_percent": 10, "device_allowlist": ["a1b2c3..."] }
```

### Response — `200 OK`

```json
{ "version": "1.4.3", "channel": "stable", "rolloutPercent": 10, "deviceAllowlist": ["a1b2c3..."] }
```

### Errors

| Status | Cause |
|---|---|
| `400` | A field fails its own constraint (e.g. `rollout_percent` out of `0`–`100`) |
| `401` | Missing/invalid access token |
| `403` | Missing `RELEASE_WRITE` |
| `404` | No release registered with that `version` |

---

## `GET /api/devices/releases`

Everything registered, and what each build is currently set to. `RELEASE_READ`.

Query: `?page=1&limit=10` (`PaginationQueryDto`). Response is the standard
`{ data, meta: { total, page, limit, lastPage } }` envelope every other list
endpoint uses.

```json
{
  "version": "v2.0.0",
  "gitSha": "abc123",
  "channel": "stable",
  "rolloutPercent": 10,
  "deviceAllowlist": ["machine-abc123"],
  "releasedAt": "2026-01-02T03:04:05.000Z",
  "artifacts": [
    { "component": "client", "arch": "linux-arm64", "sha256": "…", "size": 8419328 }
  ],
  "signedArches": ["linux-arm64", "linux-amd64"]
}
```

Ordered **`releasedAt` desc, and that ordering is load-bearing**: `pickCandidate`
takes the newest release in a channel and ignores every older one, so the top
row of a channel is the row devices actually get. A UI that orders this list any
other way will present older rows as configurable when changing them can have no
effect.

`artifacts[].size` is a `BigInt` column converted to a number at the boundary —
`JSON.stringify` throws on a `BigInt` rather than rounding it.

## `GET /api/devices`

The fleet inventory, most recently seen first. `RELEASE_READ`. Same pagination
and envelope.

```json
{
  "id": 1,
  "deviceId": "machine-abc123",
  "printerId": 7,
  "printerName": "Gulshan branch",
  "arch": "linux-arm64",
  "channel": "stable",
  "clientVersion": "v2.0.0",
  "updaterVersion": "v2.0.0",
  "clientState": "idle",
  "installedVersions": ["v1.9.0", "v2.0.0"],
  "pendingConfirm": false,
  "pinnedVersion": null,
  "pinReason": null,
  "held": false,
  "uptimeS": 3600,
  "diskFreeBytes": 8589934592,
  "lastCheckInAt": "2026-01-02T03:04:05.000Z",
  "firstSeenAt": "2025-12-01T00:00:00.000Z"
}
```

**`deviceId` is the field an allowlist is made of** — the reported
`/etc/machine-id`, which is what `Release.deviceAllowlist` stores and what
`pickCandidate` compares against. `id` is the database key and must not be sent
to the promote endpoint; an allowlist built from it matches nothing, silently.

This route returns the **whole fleet**, with no tenant filter, unlike every
other device route. That is deliberate: it exists to populate the allowlist
picker, and a release manager cannot canary a machine they cannot see. It makes
`RELEASE_READ` a fleet-wide inventory grant — see `docs/PERMISSIONS.md`.

`diskFreeBytes` is `BigInt` and converted the same way as artifact size; a
device that has never reported one stays `null` rather than becoming `0`.

---

## Summary table

| Method | Path | Guard | Body | Success |
|---|---|---|---|---|
| POST | `/api/devices/checkin` | `AuthGuard` | `CheckInDto` | `200` |
| POST | `/api/devices/logs` | `AuthGuard` | `DeviceLogBatchDto` | `200` |
| POST | `/api/devices/update-result` | `AuthGuard` | `UpdateResultDto` | `204` |
| GET | `/api/devices` | `AuthGuard` + `RELEASE_READ` | `?page&limit` | `200` |
| POST | `/api/devices/releases` | `ReleaseRegistryTokenGuard` | `RegisterReleaseDto` | `201` |
| GET | `/api/devices/releases` | `AuthGuard` + `RELEASE_READ` | `?page&limit` | `200` |
| PATCH | `/api/devices/releases/:version` | `AuthGuard` + `RELEASE_WRITE` | `PromoteReleaseDto` | `200` |

# Health Module — API Contract

Route: `GET /health` — **outside** the `/api` prefix (`main.ts`'s `setGlobalPrefix(..., { exclude: ['health', ...] })`), since container and load-balancer health checks hit it unprefixed by convention.

Source: `src/health/health.controller.ts`, built on `@nestjs/terminus`.

This is the deploy gate: `deploy.ps1` polls it after rolling a stack and rolls back if it doesn't go green. It deliberately checks only the two dependencies whose absence makes the whole API useless — **Postgres** and **Redis** — and nothing that can flap under normal load (disk/memory thresholds would cause false rollbacks on a busy box).

## Auth & guards

None. Unauthenticated, no CSRF, no rate limit beyond the global `ThrottlerGuard`. This is by design — a health check that requires credentials can't be probed by an external load balancer.

---

## `GET /health`

### Request

No parameters.

### Checks performed

| Check name | What it verifies |
|---|---|
| `database` | `PrismaHealthIndicator.pingCheck` against the live `PrismaService` connection |
| `redis` | `PING` against the BullMQ `file-process` queue's Redis client, expecting a `PONG` reply |

Both checks run in parallel via Terminus's `HealthCheckService.check([...])`.

### Response — `200 OK` (all checks pass)

```json
{
  "status": "ok",
  "info": {
    "database": { "status": "up" },
    "redis": { "status": "up" }
  },
  "error": {},
  "details": {
    "database": { "status": "up" },
    "redis": { "status": "up" }
  }
}
```

### Response — `503 Service Unavailable` (any check fails)

Terminus returns `503` automatically when any indicator reports `down`. The failing indicator's `message` carries the specific cause where available (e.g. a caught error's `.message`, or `unexpected PING reply: <value>` if Redis answered something other than `PONG`).

```json
{
  "status": "error",
  "info": {
    "database": { "status": "up" }
  },
  "error": {
    "redis": { "status": "down", "message": "connect ECONNREFUSED 127.0.0.1:6379" }
  },
  "details": {
    "database": { "status": "up" },
    "redis": { "status": "down", "message": "connect ECONNREFUSED 127.0.0.1:6379" }
  }
}
```

### Errors

| Status | Cause |
|---|---|
| `200` | Both Postgres and Redis reachable |
| `503` | Postgres unreachable, and/or Redis unreachable or answered something other than `PONG` |

### Summary table

| Method | Path | Guard | Body | Success |
|---|---|---|---|---|
| GET | `/health` | none | — | `200` (`503` if a dependency is down) |

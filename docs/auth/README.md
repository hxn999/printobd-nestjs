# Auth Module & the `anonId` Guest-Session System

This document explains two things that are tightly coupled in this codebase:

1. **The auth module** (`src/auth/*`) — JWT-based login, access/refresh cookies, and
   the two guards (`AuthGuard`, `PublicAuthGuard`) that decide who a request is.
2. **The `anonId` guest-session system** (`src/common/guest-session*`,
   `owner-context.ts`, `decorators/owner.decorator.ts`, `guest-claim.service.ts`) —
   how a signed-out visitor gets a durable, spoof-resistant identity so their
   uploads and orders belong to *them* and nobody else, and how that identity is
   folded into their account the moment they sign in.

Both systems converge on a single concept used everywhere in the printing
module: **`OwnerContext`** — `{ userId, anonId }` — the one and only source of
"who owns this resource."

---

## 1. Why this exists

Uploads and print orders can be created **before** a customer signs in (guest
checkout). Something has to say which uploads/orders belong to which visitor,
without:

- trusting anything the client sends in a request body or query string
  (`?anonId=...`, `{ "userId": 5 }`, etc. — an attacker can name *anyone's* id), and
- forcing every visitor to register just to print a document.

The fix implemented here (see `docs/hardening-plan.md #7`) is a **server-minted,
httpOnly, cryptographically random guest-session cookie**, combined with a JWT
cookie for signed-in users. A single decorator (`@Owner()`) is the *only* place
in the codebase allowed to decide where an identity comes from.

---

## 2. The auth module (`src/auth/`)

### 2.1 Components

| File | Role |
|---|---|
| `auth.controller.ts` | `POST /auth/login`, `/google`, `/refresh`, `DELETE /auth/logout`, `GET /auth/me`, password change/reset. |
| `auth.service.ts` | Password verification (timing-safe), session issuance, cookie minting, guest-order claiming, refresh-token rotation. |
| `auth.guard.ts` (`AuthGuard`) | **Requires** a valid `accessToken` JWT cookie. Populates `request.user`. Rejects (401) if missing/invalid, unless the route is `@Public()`. |
| `public-auth.guard.ts` (`PublicAuthGuard`) | **Optionally** populates `request.user` if a valid JWT cookie is present; **never rejects**. This is what lets guests through to guest-ownable endpoints. |
| `require-permission.guard.ts` | RBAC check, runs after `AuthGuard`, reads permissions resolved by `PermissionsCacheService`. |
| `refreshToken.service.ts` | Issues/rotates the long-lived `refresh_token` cookie (DB-backed, hashed). |
| `decorators/public-route.decorator.ts` | `@Public()` — marks a route as exempt from `AuthGuard`. |

### 2.2 Cookies, not headers

Both the access token and the guest session travel as **httpOnly cookies**,
never in `Authorization` headers and never in the response body:

- `accessToken` — signed JWT, `JWT_EXPIRATION_TIME` expiry (15 minutes by default; the cookie's expiry is read off the token's own `exp`), read by `AuthGuard`/`PublicAuthGuard`.
- `refresh_token` — opaque token, DB-backed (hashable, revocable), used by `POST /auth/refresh` to mint a new `accessToken`. Rotated on every use and retired rather than deleted, so it stays usable for 60s after rotation and a burst of concurrent refreshes cannot end the session — `docs/auth/session-continuity.md` has the whole refresh path and why it used to log people out roughly one `JWT_EXPIRATION_TIME` after sign-in.
- `sid` — the CSRF session identifier (`common/session-id.ts`). Authenticates nothing; it exists so the CSRF token can be bound to something that lasts the whole session. Minted at sign-in, untouched by refresh, cleared at logout. It replaced `accessToken` in that role, which expired and rotated underneath clients and so ended every session 15 minutes after login — see `docs/api/auth/clients.md`.
- `anonId` — the guest-session id (see §3). Not a JWT; just 256 bits of random data the server recognizes as its own.

All four share the same hardening logic: `httpOnly: true`, `sameSite: 'lax'`,
`secure` + `domain` gated on being deployed (`NODE_ENV === 'production'` **or**
`COOKIE_DOMAIN` being set — see `guest-session.ts` and `AuthService.getCookieOptions`).

`app.use(cookieParser())` in `main.ts` runs before `GuestSessionMiddleware` and
before every guard, precisely because all of the above depend on `req.cookies`
already being populated.

### 2.3 Login sequence

```mermaid
sequenceDiagram
    autonumber
    participant C as "Client (browser)"
    participant MW as GuestSessionMiddleware
    participant AC as AuthController
    participant AS as AuthService
    participant GC as GuestClaimService
    participant DB as "Prisma/DB"

    C->>MW: POST /auth/login (cookie: anonId=abc...)
    Note over MW: Only runs on GUEST_SESSION_ROUTES —<br/>file-process/print/print-order/payments-init,<br/>not on /auth itself
    MW->>AC: next()
    AC->>AS: login(email, password, res, req)
    AS->>AS: bcrypt.compare (always runs,<br/>even for unknown email — timing-safe)
    AS->>DB: findByEmail / lockout / active checks
    AS->>AS: issueSession(user, res, undefined, req)
    Note over AS,GC: BEFORE minting the JWT — the guest<br/>cookie is still this request's identity
    AS->>GC: claimForUser(user.id, req.cookies.anonId)
    GC->>DB: UPDATE PrintOrder SET userId=?, anonId=NULL<br/>WHERE userId IS NULL AND anonId = ?
    GC->>DB: UPDATE FileProcess SET userId=?, anonId=NULL<br/>WHERE userId IS NULL AND anonId = ?
    GC-->>AS: { orders, fileProcesses } (never throws)
    AS->>DB: getUserRoles(user.id)
    AS->>AS: sign JWT payload {id, roles}
    AS->>DB: refreshTokenService.createToken(user.id)
    AS-->>C: Set-Cookie accessToken (jwt), refresh_token (opaque)<br/>200 user name and email
```

Key points:

- `GuestClaimService.claimForUser` runs **inside** `issueSession`, which both
  `login` and `googleLogin` call — so email/password and Google sign-in claim
  guest work identically.
- It claims **only** rows where `userId IS NULL` — an order already owned by
  another account can never be reassigned by a stale/forged `anonId` cookie.
- It never throws: a successful authentication must not become a 500 because
  the claim step failed. Worst case, the guest's older orders simply stay
  invisible until the next sign-in.

### 2.4 `AuthGuard` vs `PublicAuthGuard`

```mermaid
flowchart TD
    A[Incoming request] --> B{"Which guard?"}
    B -->|AuthGuard| C{"accessToken cookie present and valid?"}
    C -->|No| D[401 Unauthorized]
    C -->|Yes| E["request.user = verified payload<br/>+ resolved permissions"]
    B -->|PublicAuthGuard| F{"accessToken cookie present and valid?"}
    F -->|Yes| E
    F -->|No, missing, or expired| G["request.user stays undefined<br/>request proceeds as guest"]
```

- `AuthGuard` is used on **admin/cross-tenant** and **printer-operator**
  routes (`GET /file-process`, `GET /print-order`, `update-status`,
  `my-printer-orders`, `:id/progress`) — these have no guest equivalent.
- `PublicAuthGuard` is used on every route that a **guest may also own**
  (upload, status poll, order create/read, "mine" listings) — see §4.

---

## 3. The `anonId` guest-session system

### 3.1 What changed and why (short version)

`anonId` **used to be** a value the client generated and sent itself — in the
request body on create, in `?anonId=` on read. Anything a client can *name*, a
client can name *for someone else*: guessing or enumerating another visitor's
`anonId` exposed their uploads, orders and file URLs. This is
`docs/hardening-plan.md #7`.

It is now:

- **minted server-side** from 32 bytes of CSPRNG entropy (`crypto.randomBytes`),
  base64url-encoded to a fixed 43-character string;
- **delivered only as an httpOnly cookie** — invisible to page JavaScript, never
  in a URL, access log, or `Referer` header;
- **shape-validated** on every read (`isServerIssuedAnonId`) — a cookie value
  that isn't exactly 43 base64url characters is treated as absent and replaced.
  This is also how old, client-generated ids get silently retired.

```mermaid
flowchart LR
    subgraph GS["guest-session.ts"]
        A[generateAnonId] -->|"32 bytes CSPRNG<br/>base64url, 43 chars"| B(anonId string)
        C[isServerIssuedAnonId] -->|"regex: 43 base64url chars, exact length"| D{"shape OK?"}
    end
```

### 3.2 Minting: `GuestSessionMiddleware`

Applied in `AppModule` to exactly the routes that can be guest-owned. The list
itself lives in `common/guest-session.ts`, next to the cookie it issues:

```ts
export const GUEST_SESSION_ROUTES = [
  'file-process',
  'print',
  'print-order',
  { path: 'payments/init', method: RequestMethod.POST },
];

consumer.apply(GuestSessionMiddleware).forRoutes(...GUEST_SESSION_ROUTES);
```

Not applied globally — `/health`, `/auth`, admin-only routes, etc. never get a
tracking cookie handed to them for no reason.

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant MW as GuestSessionMiddleware
    participant H as "Route handler (via Owner())"

    C->>MW: Any request to file-process/print/print-order/payments-init
    alt cookie anonId present and server-issued shape
        MW->>H: next() — cookie left untouched
    else missing / malformed / client-forged
        MW->>MW: anonId = generateAnonId()
        MW->>MW: req.cookies.anonId = anonId (mutate in place)
        Note over MW: so the handler for THIS request sees<br/>the same id the response is setting
        MW-->>C: Set-Cookie anonId (new value), httpOnly, sameSite=lax<br/>maxAge=180d, secure+domain if deployed
        MW->>H: next()
    end
```

Runs **before every guard**, so `@Owner()` can rely on `request.cookies.anonId`
being present whether it arrived with the request or was minted a microsecond
earlier — a brand-new visitor's very first upload works without a round trip
to "warm up" the cookie first.

Every mint is logged at `log` level with the endpoint that caused it, why the
presented cookie was not usable, the other cookie **names** on the request, and
`Sec-Fetch-Site`. A returning guest logs at `debug` only. The id is never
written to a log — only `anonIdFingerprint()`, a sha256 prefix — because holding
the id *is* owning the orders (§3.5).

#### Why the gateway callbacks are excluded

`payments/init` and not `payments`. **A route that can be entered without
cookies must never mint**, and aamarPay's `/payments/success`, `/fail`,
`/cancel` and `/ipn` are exactly that: the gateway returns the customer with a
cross-site top-level POST, and the `anonId` cookie is `SameSite=Lax`, so the
browser sends nothing. (Same reason those four paths are CSRF-exempt in
`common/csrf.ts` — there is no ambient credential on them to protect.)

Mounted on the whole group, the middleware saw an absent cookie, did its job,
and Express attached the `Set-Cookie` to the **302** that `settleAndRedirect`
returns. The browser stored it while following the redirect, so *paying rotated
the payer's identity*:

- the order still carried the old `anonId`, so `GET /print-order/my-prints`
  came back empty;
- `POST /payments/init` on their own order 404'd;
- every earlier guest order was orphaned along with it;
- and `GuestClaimService` (§3.5) could never recover them, because it looks up
  `{ userId: null, anonId }` with the cookie the browser now holds;
- as a side effect the `csrfToken` was invalidated too, since for a guest it is
  keyed on `req.cookies.anonId` (`csrf.ts`; a signed-in caller is keyed on
  `sid` instead).

`init` is also the only payments route that reads `@Owner()`. The callbacks
identify their work by `tran_id` and settle it against the gateway's own record
(`docs/aamarpay-integration.md`), so they need no identity at all.

Guarded by `guest-session.spec.ts` (the mount list, cross-checked against the
CSRF exemption list so the two cannot drift) and by `test/smoke.e2e-spec.ts`,
which asserts against the real container that a callback sets no `anonId` and
that a guest-ownable route still does.

### 3.3 Resolving identity: `OwnerContext` + `@Owner()`

`OwnerContext` (`src/common/owner-context.ts`):

```ts
type OwnerContext = { userId?: number | null; anonId?: string | null };
```

`@Owner()` (`src/common/decorators/owner.decorator.ts`) is the **single place**
allowed to populate it:

```mermaid
flowchart TD
    R[Request] --> U["userId ← request.user?.id<br/>(set ONLY by AuthGuard/PublicAuthGuard<br/>after verifying JWT signature)"]
    R --> A["anonId ← request.cookies.anonId<br/>ONLY IF isServerIssuedAnonId(...) is true"]
    U --> O[OwnerContext]
    A --> O
    style O fill:#2b6,stroke:#333
    N["Never read from:<br/>request body, query string,<br/>route params"] -. explicitly excluded .-> O
```

Every controller method that can be guest-owned takes `@Owner() owner:
OwnerContext` as a parameter and passes it straight to the service — no
controller ever reads `userId`/`anonId` off the body itself.

### 3.4 Applying identity in services: `ownerFilter` / `ownershipToStamp`

Each service in the printing module (`FileProcessService`, `PrintOrderService`,
`PrintService`) implements the same two private helpers over `OwnerContext`:

**`ownershipToStamp(owner)`** — used on **create**. Decides what ownership
columns to write:

```ts
if (owner.userId) return { userId: owner.userId, anonId: null };
if (owner.anonId) return { userId: null, anonId: owner.anonId };
throw new ForbiddenException(/* sign in or supply an anonId */);
```

**`ownerFilter(owner)`** — used on **read/update/delete**. Decides the `WHERE`
clause that scopes a query to *only* the caller's own rows:

```ts
if (owner.userId) return { userId: owner.userId };
if (owner.anonId) return { userId: null, anonId: owner.anonId };
throw new ForbiddenException(/* ... */);
```

Note `userId` always wins over `anonId` when both are present (a signed-in
user with a stale guest cookie is still just that user), and a guest filter is
always paired with `userId: null` — once a row is claimed (§2.3), its `anonId`
is cleared, so a stale cookie can never re-match a now-claimed row.

`PrintOrderService` and `PrintService` additionally have a **`visibleFilter`**,
layering in a printer operator's view of *paid* orders assigned to their
printer (`OR: [mine, { printer: { connectedUserId }, payments: { some: { status: 'SUCCESS' } } }]`)
— irrelevant to guest identity, but the reason `findOne` on an order can also
succeed for the fulfilling printer.

### 3.5 Claiming: folding guest work into an account

```mermaid
sequenceDiagram
    participant AS as AuthService.issueSession
    participant GC as GuestClaimService
    participant DB as "PrintOrder / FileProcess tables"

    AS->>GC: claimForUser(userId, anonIdFromCookie)
    alt anonId present
        GC->>DB: updateMany PrintOrder<br/>WHERE userId IS NULL AND anonId = :anonId<br/>SET userId = :userId, anonId = NULL
        GC->>DB: updateMany FileProcess<br/>WHERE userId IS NULL AND anonId = :anonId<br/>SET userId = :userId, anonId = NULL
        GC-->>AS: { orders: n, fileProcesses: m }
    else no anonId cookie
        GC-->>AS: { orders: 0, fileProcesses: 0 }
    end
```

Trust model, spelled out in the source comment: `anonId` is a client-settable
cookie, so claiming converts *"hold this value and you can read those
orders"* into *"hold this value and you own them permanently."* That widening
is accepted because producing someone else's `anonId` requires having stolen
their cookie — at which point the attacker could already read those orders
directly. The one hard guarantee is the `userId IS NULL` clause: an order
already owned by an account can **never** be moved to another one, no matter
what `anonId` is presented.

---

## 4. `anonId` in the four endpoints

All four endpoints below sit behind `PublicAuthGuard` (never `AuthGuard`) —
guests must be let through — and every one of them takes `@Owner() owner:
OwnerContext` rather than reading identity any other way.

### 4.1 File upload — `POST /file-process`

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant MW as GuestSessionMiddleware
    participant G as PublicAuthGuard
    participant Ctrl as FileProcessController
    participant Svc as FileProcessService
    participant R2 as "R2Service (object storage)"
    participant Q as "BullMQ (fileProcessQueue)"
    participant DB as Prisma

    C->>MW: POST /file-process (multipart, cookie: anonId / accessToken)
    MW->>G: ensure anonId cookie exists
    G->>Ctrl: request.user set if JWT valid; always proceeds
    Ctrl->>Ctrl: @Owner() owner = { userId?, anonId? }
    Ctrl->>Svc: create(file, owner)
    Svc->>Svc: ownershipToStamp(owner) — 403 if neither userId nor anonId
    Svc->>DB: count today's uploads for this owner (quota check)
    Svc->>Svc: validate extension + magic bytes
    Svc->>R2: uploadFile(file, uploads slash uuid dot ext)
    Svc->>DB: FileProcess.create({ ...ownership, jobId, fileKey, status: PROCESSING })
    Svc->>Q: enqueue 'process-file'
    Svc-->>C: { id, queueJobId, status }
```

- `ownershipToStamp` runs **before** the R2 upload — an unowned upload would be
  unreachable by every later query, so it's rejected before spending storage
  or a queue slot on it.
- The per-owner daily quota (`UPLOAD_QUOTA_PER_DAY`) is counted against the
  *same* ownership stamp, so a guest's quota and their post-login quota are
  the same bucket only after §3.5's claim runs.
- The response never includes a durable file URL — see the status/download
  split below.

### 4.2 Status endpoint — `POST /file-process/status`

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant G as PublicAuthGuard
    participant Ctrl as FileProcessController
    participant Svc as FileProcessService
    participant DB as Prisma

    C->>G: POST /file-process/status { fileProcessIds: [1,2,3] }
    G->>Ctrl: request.user set if JWT valid
    Ctrl->>Ctrl: @Owner() owner
    Ctrl->>Svc: findManyByIds(dto.fileProcessIds, owner)
    Svc->>Svc: ownerFilter(owner) → { userId } or { userId: null, anonId }
    Svc->>DB: findMany WHERE id IN (ids) AND ownerFilter(owner)
    DB-->>Svc: only rows the caller owns
    Svc-->>C: [{ id, status, ... }, ...]
```

This used to be an enumeration vector: a caller could poll arbitrary
sequential ids and learn who uploaded what. `ownerFilter` means the `id IN
(...)` clause is intersected with ownership — an id belonging to someone else
simply isn't in the result set, it doesn't error differently.

### 4.3 Order creation — `POST /print-order`

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant G as PublicAuthGuard
    participant Ctrl as PrintOrderController
    participant Svc as PrintOrderService
    participant DB as Prisma
    participant Pay as PaymentsService

    C->>G: POST /print-order { printerId, prints: [...] }<br/>(no userId/anonId in body)
    G->>Ctrl: request.user set if JWT valid
    Ctrl->>Ctrl: @Owner() owner
    Ctrl->>Svc: create(dto, owner)
    Svc->>Svc: ownershipToStamp(owner) — 403 if unidentified
    Svc->>DB: validate printer exists & connectedUserId != null
    Svc->>DB: fileProcess.findMany WHERE id IN (dto ids) AND same ownership clause<br/>an order can only be built from the caller's OWN uploads
    Note over Svc: fewer rows returned than requested ⇒ 404<br/>(not 403 — doesn't confirm the id exists to someone else)
    Svc->>Svc: calculate cost per print
    Svc->>DB: $transaction: PrintOrder.create({ ...ownership, status: AWAITING_PAYMENT, prints: {...} })
    Svc->>Pay: createPaymentSession({ owner, printOrderId, expectedAmount })
    Pay-->>Svc: { tran_id, gateway_page_url, payment_id }
    Svc-->>C: { orderId, paymentId, tranId, gateway_url }
```

The critical `anonId`-relevant check is the file-ownership join: `dto.prints[].fileProcessId`
values are looked up with the **same ownership clause** used everywhere else,
so an order can never be assembled from another visitor's (or another
account's) uploads, even if the attacker knows their numeric `fileProcessId`.

### 4.4 "My prints" endpoints

There isn't a single "my prints" endpoint — ownership scoping is layered
identically across three related listings. All go through `PublicAuthGuard` +
`@Owner()` + a service-level `ownerFilter`/`visibleFilter`.

| Route | Service method | Scope |
|---|---|---|
| `GET /print-order/my-prints` | `PrintOrderService.findMine` | Orders owned by `owner` (via `ownerFilter`) |
| `GET /print-order/:id` | `PrintOrderService.findOne` | `visibleFilter` — own order **or** a paid order assigned to the caller's printer |
| `GET /print/mine` | `PrintService.findMine` | Individual print line-items owned by `owner`, joined through `printOrder.userId` / `printOrder.anonId` |
| `GET /print/:id` | `PrintService.findOne` | Same `visibleFilter` pattern as orders |
| `GET /file-process/mine` | `FileProcessService.findMine` | Uploads owned by `owner` |

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant G as PublicAuthGuard
    participant Ctrl as "PrintController / PrintOrderController"
    participant Svc as "PrintService / PrintOrderService"
    participant DB as Prisma

    C->>G: GET /print/mine?page=1&limit=10 (cookie: anonId or accessToken)
    G->>Ctrl: request.user set if JWT valid
    Ctrl->>Ctrl: @Owner() owner
    Ctrl->>Svc: findMine(owner, page, limit)
    Svc->>Svc: ownerFilter(owner)
    Note over Svc: PrintService joins through the parent order:<br/>{ printOrder: { userId } } or<br/>{ printOrder: { userId: null, anonId } }
    Svc->>DB: findMany(where) + count(where), paginated
    DB-->>Svc: rows + total
    Svc-->>C: { data, meta: { total, page, limit, totalPages } }
```

`PrintService.ownerFilter` is worth calling out because it scopes through a
*relation*, not a column on `Print` itself — `Print` has no `userId`/`anonId`
of its own; ownership always flows from its parent `PrintOrder`.

---

## 5. End-to-end: guest → signed-in, across all four endpoints

```mermaid
sequenceDiagram
    autonumber
    participant C as Guest browser
    participant MW as GuestSessionMiddleware
    participant FP as "POST /file-process"
    participant PO as "POST /print-order"
    participant Auth as "POST /auth/login"
    participant Mine as "GET /print-order/my-prints"

    C->>MW: first request ever (no anonId cookie)
    MW-->>C: Set-Cookie anonId=X (httpOnly)
    C->>FP: upload file (cookie anonId=X)
    FP-->>C: FileProcess row stored with anonId=X, userId=NULL
    C->>PO: create order from that upload (cookie anonId=X)
    PO-->>C: PrintOrder row stored with anonId=X, userId=NULL
    C->>Auth: login (cookie anonId=X + credentials)
    Note over Auth: GuestClaimService reassigns both rows:<br/>userId = the signed-in account id, anonId = NULL
    Auth-->>C: Set-Cookie accessToken, refresh_token
    C->>Mine: GET /print-order/my-prints (cookie accessToken)
    Mine-->>C: the same order — now found via ownerFilter({userId})
```

This is the scenario the whole system exists to make correct: **the order the
guest placed five minutes ago is not lost or hidden the moment they create an
account** — it is deliberately, auditably re-owned exactly once, and only
because they proved control of both the account and the cookie in the same
request.

---

## 6. Threat model summary

| Old behavior (pre-hardening) | Now |
|---|---|
| `anonId` sent by the client in body/query | `anonId` minted server-side, httpOnly cookie only |
| Any 43-ish string accepted | Regex-validated exact shape; anything else replaced |
| `?anonId=` readable/settable via URL | No query-string path exists in `@Owner()` at all |
| Guest orders permanently invisible after login | Claimed once, atomically, only for `userId IS NULL` rows |
| Status/`findOne` endpoints leaked existence via 403 vs 404 | Not-owned and not-found both return 404 |
| File uploads unscoped, unlimited | Scoped by `ownershipToStamp`, quota-checked per owner |

Related reading: `docs/hardening-plan.md` (items **#1**, **#7**, **#19**, **#26**,
**#27** cover ownership spoofing, the guest-session redesign, login timing
oracles, lockout oracles, and cookie `domain` handling respectively).

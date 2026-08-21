# Print-order — ownership and access

Who may see and do what, and where each decision is made.
Back to the [index](./README.md).

Guard selection and the request pipeline are
[`docs/modules/auth/guards-and-authorization.md`](../auth/guards-and-authorization.md);
the guest-session mechanism itself is [`docs/auth/README.md`](../../auth/README.md).
This page is what this module does with the identity it is handed.

---

## 1. Where identity comes from

Exactly two sources, and neither is anything a client can name:

```mermaid
flowchart LR
    RQ[Request] --> G{"guard on the route"}
    G -->|PublicAuthGuard| U1["request.user set if a valid<br/>accessToken cookie is present;<br/>never rejects"]
    G -->|AuthGuard| U2["request.user, or 401"]
    U1 --> OW["@Owner()<br/>common/decorators/owner.decorator.ts:22"]
    CK["cookie: anonId<br/>(httpOnly, server-minted)"] --> OW
    OW --> OC["OwnerContext { userId, anonId }"]
    U2 --> RU["req.user.id → printer routes"]

    BODY["request body / query / params"] -.->|"NEVER"| OW
    style BODY fill:#f8514922,stroke:#f85149
```

`@Owner()` is the **only** place allowed to build an identity. It reads
`request.user?.id` (populated only by a guard, after verifying the JWT
signature) and `request.cookies[GUEST_SESSION_COOKIE]` — and only if it passes
`isServerIssuedAnonId`. The `?anonId=` query fallback that used to sit there is
gone: a value a caller can put in a URL is a value a caller can put *someone
else's* value into (`docs/hardening-plan.md` #7).

`CreatePrintOrderDto` carries **no** `userId` and **no** `anonId`
(`dto/create-print-order.dto.ts:80`). Both used to be there and were written
straight to the row. `print-order.service.spec.ts:1858` asserts their absence —
re-adding either re-opens the hole.

Which routes use which:

| Route | Guard | Identity |
|---|---|---|
| `POST /print-order` | `PublicAuthGuard` | `@Owner()` |
| `GET /print-order` | `AuthGuard` + `RequirePermissionGuard('PRINT_ORDER_READ')` | JWT; **unscoped** |
| `GET /print-order/my-prints` | `PublicAuthGuard` | `@Owner()` |
| `GET /print-order/my-printer-orders` | `AuthGuard` | `req.user.id` → printer |
| `POST /print-order/update-status` | `AuthGuard` | `req.user.id` → printer |
| `POST /print-order/:id/progress` | `AuthGuard` | `req.user.id` → printer, + reported `device_id` |
| `GET /print-order/:id/details` | `AuthGuard` + `RequirePermissionGuard('PRINT_ORDER_READ')` | JWT; **unscoped** |
| `GET /print-order/:id` | `PublicAuthGuard` | `@Owner()` |
| `DELETE /print-order/:id` | `PublicAuthGuard` | `@Owner()` |

Every one of these is classified in `src/access-control.spec.ts:153`–`:218`; an
unclassified route fails that suite.

`GuestSessionMiddleware` is mounted on `print-order`
(`src/common/guest-session.ts:53`), so a guest's first request to this module
mints the cookie. Payment callback routes are deliberately **not** on that list —
minting a cookie on a route entered without one hands a new identity to a caller
who already had one, and on `/payments/success` that cost the payer their own
order.

---

## 2. The three filters

All three are private methods on `PrintOrderService`, and all three are mirrored
in `PrintService` (`print.service.ts:56`, `:73`, `:83`) and `FileProcessService`.
**They are duplicated deliberately** — they must never drift, and each carries a
comment naming the others.

### `ownerFilter(owner)` — `:139`

```ts
if (owner.userId) return { userId: owner.userId };
if (owner.anonId) return { userId: null, anonId: owner.anonId };
throw new ForbiddenException('Sign in to access orders');
```

Used by `findMine` (`:804`), `cancel` (`:730`), and indirectly by
`visibleFilter`.

Two rules encoded here:

- **The guest clause is `userId: null` AND `anonId`, never `anonId` alone.** A
  guest who learns another guest's `anonId` cannot reach rows an account has
  since claimed. This is the hard limit the whole guest model rests on.
- **A presented `anonId` is ignored once `userId` is present.** It is not needed:
  `ownershipToStamp` gives an authenticated caller's rows a `userId`, so a
  signed-in user never owns a guest row, and anything from before they signed in
  was rewritten by `GuestClaimService` at login. Honouring it would only widen
  what a stolen guest cookie reaches (`:135`).

### `ownershipToStamp(owner)` — `:154`

```ts
if (owner.userId) return { userId: owner.userId, anonId: null };
if (owner.anonId) return { userId: null, anonId: owner.anonId };
throw new ForbiddenException('Sign in to place an order');
```

An authenticated caller wins **and clears `anonId`**, so a client cannot put a
second identity on the row and later read it back through the guest path.

It is called *first* in `create` (`:195`), before any DB work: an ownerless order
is refused before anything is looked up. The same shape is inlined into the
scoped `fileProcess` lookup at `:263`.

### `visibleFilter(owner)` — `:165`

`ownerFilter`, plus — **only if signed in** — orders on a printer the caller
operates that carry a `SUCCESS` payment:

```ts
{ OR: [ mine,
        { printer: { connectedUserId: owner.userId },
          payments: { some: { status: 'SUCCESS' } } } ] }
```

Used by `findOne` (`:682`) only. A guest gets no printer branch at all, because a
guest has no `userId` to match `connectedUserId` against.

| | `ownerFilter` | `visibleFilter` |
|---|---|---|
| `findMine`, `cancel` | ✔ | |
| `findOne` | | ✔ |

**`cancel` uses `ownerFilter` on purpose** (`:728`): a printer operator may
*fulfil* an order, never delete one.

---

## 3. The 403 that is not an authorization failure

`ownerFilter` and `ownershipToStamp` throw `ForbiddenException` when the caller
has **neither** identity. This is not "you may not do this" — it is "there is no
`where` clause I could safely build", and the alternative would be an unfiltered
query. There is no code path in this module that runs unscoped except `findAll` and
`findOneForAdmin`, both of which are permission-gated.

| Verbatim message | Thrown from |
|---|---|
| `Sign in to access orders` | `print-order.service.ts:146` |
| `Sign in to place an order` | `print-order.service.ts:161` |
| `Sign in or supply an anonId to access prints` | `print.service.ts:63` |

In practice a browser hitting these routes always has an `anonId`, because
`GuestSessionMiddleware` mints one. Seeing this 403 usually means cookies are not
round-tripping at all — see
[`docs/error-catalog.md`](../../error-catalog.md) §1.

> The `print.service.ts` message still says "or supply an anonId", which is a
> leftover from before the query-parameter path was removed. There is no way for
> a caller to supply one other than the cookie.

---

## 4. 404, never 403

Every foreign or absent id in this module is a **404**. A distinct 403 would
confirm the row exists.

| Site | Line | Message |
|---|---|---|
| `findOne` | `:696` | `PrintOrder 15 not found` |
| `cancel` | `:746` | `PrintOrder 15 not found` |
| `create` — a file that is absent *or* someone else's | `:275` | `FileProcess records not found: 42` |
| `reportProgress` — wrong printer, or unpaid | `:1139` | `Order 15 not found` |
| `PaymentsService.resolveOrderAmount` — not the caller's order | `payments.service.ts:198` | `Print order not found` |

The two deliberate exceptions, both on printer-operator routes where the caller
has already proven which printer they are:

| Site | Status | Why a 403 is safe here |
|---|---|---|
| `updateStatuses` — orders on another printer | 403 | the caller named ids that exist; the batch is all-or-nothing and naming them is what makes the error actionable |
| `updateStatuses` — orders still awaiting payment | 403 | same |

---

## 5. The guest handoff

An order is created by an account (`userId`) **or** by a guest session
(`anonId`) — never both. The columns are stamped once, at create time.

```mermaid
flowchart LR
    G["guest places order<br/>{userId: null, anonId: X}"] -->|"signs in later"| CLAIM["GuestClaimService.claimForUser<br/>updateMany WHERE userId IS NULL AND anonId = X<br/>SET userId = N, anonId = NULL"]
    CLAIM --> OWNED["{userId: N, anonId: null}"]
    U["signed-in user places order"] --> OWNED
    OWNED -.->|"never"| G
```

Owned by `src/common/guest-claim.service.ts` and called from
`AuthService.issueSession` **before** the session cookies exist, while the guest
cookie is still the identity the request arrived with. Four properties, all
documented in
[`docs/modules/auth/integration.md`](../auth/integration.md#3-the-guest-handoff):
it never throws, it only touches `userId IS NULL` rows, `req` is optional, and it
is sequential rather than transactional.

From this module's side, the consequence is simply: **an order placed as a guest
becomes visible after login instead of vanishing**, and once claimed it can never
be reached through the guest path again — `ownerFilter`'s `userId: null` clause
sees to that.

---

## 6. Printer-operator visibility, precisely

An operator is a `User` whose id appears as `Printer.connectedUserId`. There is
no role or permission involved — the link is the authorization.

| Route | What the operator sees | Clause |
|---|---|---|
| `my-printer-orders` | their printer's `RECEIVED` orders with a `SUCCESS` payment | `:894` |
| `findOne` | any order on their printer with a `SUCCESS` payment, in any status | `:170` |
| `PrintService.findOne` / `findMine` | line items of the same | `print.service.ts:73` |
| `GET /file-process/:id/download-url` | the bytes, for a paid order on their printer | `FileProcessService.isPrinterForFile` |
| `update-status` | write access to their printer's orders | `:990` |
| `cancel` | **nothing** — owner-only | `:728` |

`resolvePrinterIdentity(userId)` (`device-identity.service.ts:74`) is the lookup,
and it 404s `No printer connected to this user` for a caller with no printer.
It is cached for 60s in the `printer` namespace — see
[caching §6](./caching.md#6-the-other-namespace-this-module-reads).

---

Next: [integration.md](./integration.md) · [caching.md](./caching.md) · back to
the [index](./README.md).

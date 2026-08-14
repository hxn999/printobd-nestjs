# Feedback module — `/api/feedback/*`

What customers say about their prints, tied to the order they are talking about.
`src/printing/feedback/`.

> **The one rule.** A submission is never refused for want of an order. Ownership
> is enforced when an order id is *named* — a caller may only attach feedback to
> their own order — but a caller with no order, or no identity at all, still gets
> their answer stored. The whole feature is worthless if the path that records a
> complaint can itself fail.

---

## Why it exists

Nothing a customer thought about a print reached this system. A failed upload, a
payment that stalled, a jammed tray: invisible unless someone wrote in.

The design follows from wanting a high response rate. The dialog is one required
tap — a 1–5 rating — plus an optional sentence. Once the rating is known the
client reveals a fixed multi-select: 1–3 stars asks what went wrong, 4–5 asks
what they liked. That branch is the part worth reading in aggregate.
`UPLOAD_FAILED` appearing forty times last week is a bug report; "how was your
experience?" is not.

## Files

| File | Role |
|---|---|
| `feedback.controller.ts` | Three routes: the customer write, the admin list, the admin summary. |
| `feedback.service.ts` | Order resolution and ownership scoping, the listing, the aggregation. |
| `dto/create-feedback.dto.ts` | The submission. Rating required, everything else optional. |
| `dto/list-feedback.dto.ts` | `PaginationQueryDto` plus a rating filter. |

## Which order feedback attaches to

The form is open on the site generally, not only after a print, so the client
often has no order in hand. `FeedbackService.resolveOrderId` decides, in order:

1. **`printOrderId` sent** — verified against the caller's own orders before it
   is trusted. A foreign or unknown id is a **404**, not a 403: a 403 confirms
   the row exists, which is what a caller probing ids is after. Same rule as
   `PrintOrderService.findOne`.
2. **No id, caller has an identity** — the most recent order they own. Someone
   opening the form unprompted is almost certainly talking about their last
   print.
3. **No id and no order, or no identity at all** — stored with
   `printOrderId: null`. Feedback from someone who bounced off the product
   before their first print is the feedback most worth having.

Ownership scoping mirrors `PrintOrderService.ownerFilter` exactly — an
authenticated caller matches on `userId`, a guest matches only *unclaimed* orders
carrying their `anonId`, and a presented `anonId` is ignored once `userId` is
present. The one deliberate difference is that no identity returns `null` instead
of throwing, which is case 3 above.

## Auth

| Route | Guard | Who |
|---|---|---|
| `POST /feedback` | `PublicAuthGuard` + `@Owner()` | Anyone. Signed-in, guest, or neither. |
| `GET /feedback` | `AuthGuard` + `FEEDBACK_READ` | Admin. Cross-tenant. |
| `GET /feedback/summary` | `AuthGuard` + `FEEDBACK_READ` | Admin. Cross-tenant. |

The write side is as open as the order side is, because guests place orders and
their experience is the one being asked about. Identity still comes from
`@Owner()` — a guard-verified JWT or the httpOnly guest cookie — and never from
the body; `userId`/`anonId` are not fields on the DTO, so with the global pipe's
`forbidNonWhitelisted` sending either is a 400.

`POST /feedback` is the only `session`-classified route in `access-control.spec.ts`
exempt from "refuses a caller with no identity". The exemption is enumerated
there by name, with a test asserting it covers only that route, because
"this endpoint accepts anonymous callers" should cost a reviewed diff.

**CSRF applies**, as it does to every write — the client needs a token from
`GET /api/csrf-token` first. The route is throttled to 10/min rather than the
global 100: it is an unauthenticated write that stores caller-supplied text.

**`feedback` is deliberately absent from `GUEST_SESSION_ROUTES`.** That list
decides which routes may *mint* a guest cookie, and its rule is that a route
enterable without cookies must never appear on it. Reading an existing cookie
needs no entry, and a caller arriving with none has no orders for a freshly
minted identity to find anyway.

## What never leaves the API

`anonId`. Holding one *is* owning that guest's orders (`guest-session.ts`), so it
is absent from the admin listing — not redacted at the edge, but never selected
into the response shape. The list reports `isGuest: true` instead, which is all
it needs to say. Pinned by a test in `feedback.service.spec.ts`.

## Tags

`FeedbackTag` is a Postgres enum, so the set is enforced by the database rather
than by a client-side constant. Which branch a tag belongs to is a UI concern and
is **not** enforced server-side: a `FAST` tag on a two-star row is a misclick, and
rejecting it would cost a support ticket to save a row.

`OTHER` has no text field of its own — the detail lands in `message`, which keeps
the dialog to one text box.

Adding a thirteenth tag needs its own migration, separate from any migration that
uses it: Postgres refuses a new enum value in the transaction that created it
(`prisma/MIGRATIONS.md`).

## Schema notes

`Feedback` hangs off `PrintOrder` the way `PrintOrderProgress` does, but with
`onDelete: SetNull` on both relations rather than `Cascade`. Deleting the order a
complaint is about must not delete the complaint; the row survives with its
rating, its tags and its text, which is the part anyone reads.

Every column but `rating` is nullable, for the reason in the one rule above.

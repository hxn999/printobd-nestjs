# Feedback Module — API Contract

Base path: `/api/feedback` (`API_PREFIX` = `api`).

Source: `src/printing/feedback/feedback.controller.ts`, `src/printing/feedback/feedback.service.ts`.

A **feedback** row is one customer's answer about one print: a 1–5 rating, an optional sentence, and any number of fixed tags. It is linked to the `PrintOrder` it is about — supplied by the post-print dialog, or resolved to the caller's most recent order when the always-open form is used.

## Auth & guards, by route

| Route | Guard | Permission |
|---|---|---|
| `POST /feedback` | `PublicAuthGuard` + `@Owner()` | — (anyone, including guests and callers with no session) |
| `GET /feedback` | `AuthGuard` + `RequirePermissionGuard` | `FEEDBACK_READ` |
| `GET /feedback/summary` | ″ | `FEEDBACK_READ` |

`POST /feedback` is open on purpose. Guests place orders here, so restricting the write to accounts would silently exclude a large share of the people whose experience is being asked about — and a caller with no identity at all is still recorded, unowned, because someone who left before their first print is worth hearing from. Identity comes from `@Owner()` and never from the body.

`FEEDBACK_READ` is cross-tenant: it is every customer's own words, so it belongs with `FILE_PROCESS_READ` rather than with the CRUD permissions. There is no admin write route — customers are the only authors — so `FEEDBACK_WRITE` is seeded but grants nothing today.

Global pipeline as everywhere else: `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })`, CSRF on non-GET, errors normalized to `{ statusCode, message, requestId }`. `POST /feedback` is throttled to **10/min** rather than the global 100.

---

## `POST /feedback`

Submit feedback. `201 Created`.

```jsonc
{
  "rating": 4,                       // required, integer 1-5
  "message": "printer was jammed",   // optional, <= 2000 chars
  "tags": ["PRINTER_PROBLEM"],       // optional, FeedbackTag[]
  "printOrderId": 123,               // optional
  "isFirstOrder": true               // optional
}
```

Response:

```jsonc
{
  "id": 41,
  "rating": 4,
  "message": "printer was jammed",
  "tags": ["PRINTER_PROBLEM"],
  "printOrderId": 123,
  "isFirstOrder": true,
  "createdAt": "2026-08-14T10:11:12.000Z"
}
```

| Status | When |
|---|---|
| `201` | Stored. Always, unless the body is invalid or a named order is not the caller's. |
| `400` | `rating` missing or outside 1–5, `message` over 2000 chars, an unknown tag, or an unrecognised field (`forbidNonWhitelisted` — this is what rejects `userId`/`anonId` in the body). |
| `404` | `printOrderId` was sent and is not an order this caller owns. Deliberately not 403; a 403 would confirm the order exists. |
| `429` | More than 10 submissions in a minute. |

### `printOrderId` resolution

| Client sends | Caller | Result |
|---|---|---|
| an id they own | anyone | linked to that order |
| an id they do not own | anyone | `404`, nothing written |
| nothing | has orders | linked to their **most recent** order |
| nothing | signed in / guest, no orders | stored with `printOrderId: null` |
| nothing | no session at all | stored with `printOrderId: null`, `userId: null`, `anonId: null` |

### `FeedbackTag`

Postgres enum, so the set is DB-enforced. Multi-select; any number may be sent.

| Shown on 1–3 stars | Shown on 4–5 stars |
|---|---|
| `UPLOAD_FAILED` | `FAST` |
| `PAYMENT_PROBLEM` | `EASY_TO_USE` |
| `TOO_SLOW` | `CONVENIENT` |
| `PRINTER_PROBLEM` | `PRICE` |
| `FORMATTING_PROBLEM` | `PRINT_QUALITY` |
| `CONFUSING` | |
| `OTHER` | `OTHER` |

Which branch a tag belongs to is a **client** concern — the server accepts any tag against any rating. `OTHER` has no text field of its own; the detail goes in `message`.

---

## `GET /feedback`

Cross-tenant listing, newest first.

Query: `page` (default 1), `limit` (default 10), `rating` (optional, 1–5).

```jsonc
{
  "data": [
    {
      "id": 41,
      "rating": 2,
      "message": "took forever",
      "tags": ["TOO_SLOW"],
      "isFirstOrder": false,
      "createdAt": "2026-08-14T10:11:12.000Z",
      "isGuest": false,
      "user": { "id": 4, "fullName": "…", "email": "…" },
      "printOrder": { "id": 123, "name": "thesis.pdf", "serialNo": "08-100", "printerId": 7 }
    }
  ],
  "meta": { "total": 25, "page": 1, "limit": 10, "lastPage": 3 }
}
```

`user` and `printOrder` are `null` for a guest and for an unlinked row respectively. **`anonId` is never returned** — holding one *is* owning that guest's orders (`guest-session.ts`), so it is not selected into the response at all; `isGuest` carries the only part an admin needs.

`serialNo` is included because it is what a counter conversation about a complaint actually uses.

---

## `GET /feedback/summary`

Aggregates over the whole table. Constant-size response.

```jsonc
{
  "total": 128,
  "averageRating": 4.21,            // null when total is 0, never 0
  "byRating": [
    { "rating": 1, "count": 4 },
    { "rating": 5, "count": 80 }
  ],
  "byTag": [
    { "tag": "FAST", "count": 61 },
    { "tag": "UPLOAD_FAILED", "count": 12 }
  ]
}
```

`byRating` omits ratings with no rows. `byTag` is sorted by count descending and comes from a `SELECT unnest("tags") … GROUP BY 1` — Prisma's `groupBy` cannot group by the elements of an array column, and counting in Node would mean pulling every row.

`averageRating` is `null` rather than `0` on an empty table: the scale starts at 1, so a zero would read as unanimous one-star on a fresh deploy.

---

## Client flow

```
print completes
  └─> dialog: ★★★★★
        └─ on selection ─> tag chips for that branch (1-3 problems | 4-5 praise)
                            └─> optional "What could we improve?" box
                                  └─> POST /api/feedback  { rating, tags, message, printOrderId }
```

The always-open form on the site is the same dialog minus `printOrderId`; the server attaches the newest order itself. Fetch a CSRF token from `GET /api/csrf-token` before the POST, as with every write.

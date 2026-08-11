# API error catalog

Every error this API returns goes through `AllExceptionsFilter`
(`src/common/all-exceptions.filter.ts`) and comes back in one shape:

```json
{ "statusCode": 400, "message": "...", "requestId": "uuid" }
```

`message` is either a string (most `HttpException`s) or, for `ValidationPipe`
failures, an array of strings (one per failing field). `requestId` is logged
server-side alongside the real stack trace — quote it when asking for a log
lookup instead of pasting the client-visible message, since anything not
thrown deliberately (a raw Prisma or JS error) is deliberately flattened to a
generic message before it reaches the client (#28 in `docs/hardening-plan.md`).

This file lists every error the backend can hand back, grouped by where it
comes from, with the concrete trigger and the fix on each side. "Frontend
fix" means: this is what a correct client does either to avoid the error or
to handle it gracefully. "Backend fix" is only listed where the error
indicates a bug rather than a legitimate rejection.

---

## 1. Cross-cutting (can happen on almost any route)

| Message | Status | Fires when | Frontend fix | Notes |
|---|---|---|---|---|
| `"property X should not exist"` | 400 | Global `ValidationPipe` (`whitelist: true, forbidNonWhitelisted: true`, `src/main.ts`) sees a body or query field the DTO doesn't declare. | Stop sending the field. Check the DTO in `src/**/dto/*.ts` for the current accepted shape — several fields were deliberately removed (`anonId`, `userId`, `amount`, `currency` — see `docs/hardening-plan.md`). | This is the error from the `?anonId=` case earlier in this conversation. |
| `"X must be a string"` / `"X must be an integer"` / etc. | 400 | `class-validator` decorator failure on a declared field (wrong type, missing `@IsOptional`). | Match the DTO's declared type exactly; check `enableImplicitConversion: false` — numeric query params are **not** auto-coerced, so `?page=2` arrives as the string `"2"` unless the controller does `+page`. | |
| `"invalid csrf token"` | 403 | `doubleCsrfProtection` middleware (`src/common/csrf.ts`) rejects a non-GET request with a missing/stale/mismatched `x-csrf-token` header. | `GET /api/csrf-token` once on page load, store the returned `csrfToken`, send it as `x-csrf-token` on every `POST`/`PUT`/`PATCH`/`DELETE`. **Re-fetch after** login, `/auth/refresh`, and logout — the token is bound to the identity cookie and invalidates when that cookie rotates. | Exempt routes (aamarPay callbacks) don't need this: `/api/payments/success`, `/fail`, `/cancel`, `/ipn`. |
| `"ThrottlerException: Too Many Requests"` | 429 | `ThrottlerGuard` (global default 100 req/min; `login`/`forgot-password`/`reset-password` 5/min; `refresh` 20/min; `POST /file-process` 10/min). | Back off and retry after the window; for login specifically, don't hammer retry on a 401 — surface the failure to the user instead of auto-retrying. | Per-IP, not per-account — a shared office IP can trip this for multiple legitimate users. |
| `"Cannot GET /some-path"` (Express default, not JSON) | 404 | Route doesn't exist, **or** it's missing the `/api` prefix (`app.setGlobalPrefix('api', { exclude: ['health'] })`, `src/main.ts`). | Every route except `/health` lives under `/api/*`. Audit for hardcoded unprefixed paths. | Won't have `requestId` — it never reaches `AllExceptionsFilter`, Express's router 404s first. |
| `"Access token is missing"` | 401 | `AuthGuard` — route requires a real signed-in session and no `accessToken` cookie was sent. | Either sign in first, or if the route should also work for guests, check whether it should use `PublicAuthGuard` instead (backend question, not a frontend one). | |
| `"Invalid or expired token"` | 401 | `AuthGuard` — `accessToken` cookie present but signature/expiry check fails. | Call `/api/auth/refresh` (with `credentials: 'include'`) to mint a new access token, then retry the original request once. If refresh also fails, send the user to login. | |
| `"User permissions not found"` / `"Insufficient permissions"` | 403 | `RequirePermissionGuard` — caller's JWT carries no permissions array, or lacks the specific code the route requires (e.g. `FP_R`, `PT_R`, `PO_R`). | Don't show admin/cross-tenant screens (`GET /file-process`, `GET /print`, `GET /print-order`) to users who don't hold the permission; use the `/mine` variant instead. | Permission codes are seeded per role in `prisma/seed.ts`. |
| `"Sign in to access orders"` / `"Sign in to place an order"` / `"Sign in or supply an anonId to access uploads"` / `"...to upload"` / `"...to access prints"` | 403 | `ownerFilter`/`ownershipToStamp` in `print-order.service.ts`, `file-process.service.ts`, `print.service.ts` — the request carries **neither** a valid `accessToken` **nor** a valid guest-session cookie. | Make sure the guest-session cookie exists before this call. It's minted by `GuestSessionMiddleware` on first hit to `/file-process`, `/print`, `/print-order`, `/payments` — send the request with `credentials: 'include'` so cookies round-trip at all, especially cross-origin. | If this fires for a browser that should have a cookie, check `COOKIE_DOMAIN`/`SameSite` config and that the frontend origin is on the CORS allowlist. |
| `<resource> not found` (404, various) e.g. `"PrintOrder 5 not found"`, `"FileProcess 5 not found"` | 404 | Row genuinely absent, **or** it exists but belongs to a different owner. **Same message either way, by design** — a distinguishable 403 would let a caller enumerate other users' ids. | Treat any 404 on an owned resource as "not visible to you" — don't assume the id is wrong; check you're using the right session/cookie. | Don't try to special-case "doesn't exist" vs "not yours" in the UI — the backend won't tell you which. |
| `"A record with this value already exists"` | 409 | Fallback in `AllExceptionsFilter` for Prisma `P2002` (unique constraint) not caught by a specific handler. | Surface as "already exists"; for a specific field-level unique-constraint error, check whether the relevant service throws a more specific `ConflictException` instead (see per-domain tables below). | |
| `"Record not found"` | 404 | Fallback for Prisma `P2025` not caught by a specific `NotFoundException`. | Generic "not found" handling. | Indicates a code path that doesn't yet have its own explicit check — harmless but a candidate backend cleanup. |
| `"Invalid request"` | 400 | Fallback for any other Prisma `PrismaClientKnownRequestError` code. | Generic 400 handling; if this shows up often for one action, worth reporting — it means an un-mapped Prisma error code. | Backend: consider adding a specific `NotFoundException`/`BadRequestException` for whatever triggers this once it's identified from `requestId` logs. |
| `"Internal server error"` | 500 | Anything not an `HttpException` and not a known Prisma error — a genuine bug or unhandled edge case. | Show a generic "something went wrong, try again" — there is nothing actionable in the message by design. | **Always worth reporting with the `requestId`** — this is the one bucket that's never an intentional rejection. |
| Non-numeric `:id` route param → old behavior was 500, e.g. `/file-process/abc` | 400 (`"Validation failed (numeric string is expected)"`) | `ParseIntPipe` on `:id` params (applied to every controller — #29 in the hardening plan). | Don't construct URLs with non-numeric ids; if this fires, it's a frontend routing bug (bad id in a link/state). | |

---

## 2. Auth (`/api/auth/*`)

| Message | Status | Fires when | Frontend fix |
|---|---|---|---|
| `"Invalid credentials"` | 401 | Wrong email, wrong password, **or account locked** (5 failed attempts, 15 min lock) — all three deliberately return the identical message/status/timing so none can be distinguished from outside (#19, #26). | Show one generic "invalid email or password" message. Don't try to detect lockout from the response — it's indistinguishable on purpose. |
| `"Account is deactivated"` | 401 | Login, or a refresh where the account was deactivated mid-session (all sessions get revoked at that point too). | Sign the user out client-side and show a "contact support" message; don't auto-retry. |
| `"Login failed"` | 400 | Any unexpected error during login not caught above (DB error etc.) — deliberately generic so the real error/message never reaches the client (#19). | Generic failure toast; report with `requestId` if it repeats. |
| `"No refresh token"` | 401 | `POST /auth/refresh` called with no `refresh_token` cookie. | Don't call refresh proactively without checking a cookie exists; on this response, send the user to login. |
| `"Invalid refresh token"` | 401 | Catch-all for refresh failure — expired, malformed, reused, or user deactivated. Specific reasons (`Token expired`, `Malformed refresh token`, `Possible token reuse detected`) are preserved for some paths, collapsed for others; see `docs/hardening-plan.md` Tier 2 note. | Treat any of these as "session invalid" → clear local auth state, redirect to login. **`"Possible token reuse detected"` in particular means the refresh-token rotation chain was broken (used twice)** — this revokes the whole session family; don't attempt silent retry. |
| `"User ID is missing from request"` | 400 | `auth.controller.ts` — an authenticated route reached without `request.user.id` populated (guard misconfiguration, not a normal client error). | Shouldn't be reachable by a well-formed client; if seen, backend bug — report with `requestId`. |
| `"Incorrect old password"` | 400 | `POST /auth/change-password` with a wrong current password. | Standard "current password incorrect" field-level error. |
| `"Invalid or expired password reset token"` | 400 | `POST /auth/reset-password` with a token that's wrong, already used (tokens are single-use, deleted on redemption), or older than 15 minutes. | Send the user back to "forgot password" to request a new link; don't let them retry the same token. |
| `"User not found"` | 404 | Edge case in the refresh path where the token is valid but the user row is gone. | Treat as session-invalid, same as `"Invalid refresh token"`. |
| `"Invalid Google token"` | 401 | `POST /auth/google` — the ID token failed verification (bad signature, expired, wrong audience). | Re-run Google Sign-In for a fresh token. Full contract: `docs/api/auth/google-login.md`. |
| `"Google account has no verified email"` | 401 | `POST /auth/google` — token verified but Google reports no email or `email_verified: false`. | Offer email/password signup, or ask the user to verify their email with Google first. |
| `"Google sign-in is not configured"` | 503 | `POST /auth/google` — `GOOGLE_CLIENT_ID` unset in the backend env. | Hide the "Sign in with Google" button; this is a deploy/config issue, not a per-request one. |

**Contract notes:** `POST /auth/reset-password` takes `token` in the **body**, not the query string (moved under #23) — a frontend still doing `?token=` gets a validation error for a missing required field, not the reset-specific message above.

---

## 3. File upload (`/api/file-process`)

| Message | Status | Fires when | Frontend fix |
|---|---|---|---|
| `"No file was uploaded under field \"file\""` | 400 | Multipart request sent with no file, or the field isn't named `file`. | Confirm the `FormData` key is exactly `"file"`. |
| `"Unsupported file type. Allowed: ..."` (multer `fileFilter`, cheap filename check) or `"Unsupported file type \"X\""` (`upload-validation.ts`, checked again on extension) | 400 | Extension isn't in the allowlist (PDF, common image types, common Office types — see `ALLOWED_UPLOAD_EXTENSIONS` in `upload-validation.ts`), or only the double-extension trick fooled the filename check (`invoice.pdf.exe` is read by its **final** extension). | Validate/restrict file picker `accept` to the same allowlist client-side so users get instant feedback instead of a round trip. |
| `"File contents do not match its \"X\" extension"` | 400 | Magic-byte check fails — file renamed to a different extension than its actual content (e.g. an `.exe` renamed to `.pdf`). | Same as above — client-side extension filtering won't catch this case (that's the point), so just surface the message as-is. |
| Multer `LIMIT_FILE_SIZE` (surfaces as a plain error, not the JSON shape above, or via `fileFilter`'s `BadRequestException`) | 400/413-shaped | File exceeds `MAX_UPLOAD_MB` (default 25 MB). | Check file size client-side before upload and show a clear size-limit message rather than waiting on the round trip. |
| `"Upload limit of 50 per day reached"` | 400 | Per-owner rolling-24h upload quota (`UPLOAD_QUOTA_PER_DAY`, `file-process.service.ts`). | Surface as a rate-limit message distinct from validation errors — this is per account/guest session, not per IP, so switching networks won't help the user. |
| `"FileProcess X not found"` | 404 | `GET /:id`, `GET /:id/download-url`, `DELETE /:id` on an id that's absent or not owned by the caller. | Standard 404 handling. |
| `"FileProcess X has no stored object to download"` | 404 | `getDownloadUrl` on a row whose upload never actually completed (no `fileKey`/legacy `fileUrl`). | Shouldn't happen for a normal upload flow; if seen, the create step likely failed silently — check whether `create` actually succeeded before polling status. |

**Contract notes:** `POST /file-process` no longer returns `fileUrl` — fetch `GET /file-process/:id/download-url` (5-minute-TTL signed URL) when you need to read the file. `?anonId=` on any route here is rejected outright (see §1's whitelist row) — identity comes from cookies only.

---

## 4. Print orders (`/api/print-order`)

| Message | Status | Fires when | Frontend fix |
|---|---|---|---|
| `"Printer X not found"` | 404 | `printerId` in the order doesn't exist. | Refresh the printer list before submitting — it may be stale client-side state. |
| `"Printer X is not currently accepting orders"` | 400 | Printer exists but has **no connected operator** (`connectedUserId === null`) — nobody could ever see or fulfil the order. This is today's example error. | Don't let a user select a printer with no connected operator in the first place — filter the printer picker by this condition, or grey it out with an explanit tooltip, instead of only discovering it at checkout. Backend-visible signal: `GET` printer endpoints should expose whether `connectedUserId` is set so the frontend can filter/gray it out — check with backend whether that's already in the printer list response. |
| `"Printer X is not accepting new orders right now. It is finishing the jobs already in its queue — please try again later, or choose another printing point."` | 400 | The printer's `state` is `DRAINING` — the shop has deliberately closed to new business while it works off what customers have already paid for. | A temporary, self-resolving condition: offer "try again later" *and* a way to pick a different printing point. Don't disable the whole checkout flow — other printers are fine. If you cache a printer list, this is the signal to refresh it. |
| `"Printer X is out of service. Please choose another printing point."` | 400 | The printer's `state` is `OFFLINE` — broken, stolen, or being moved. | Not self-resolving. Steer the user to another printing point and don't offer a retry against this one. Ideally drop it from the selectable list until it returns. |
| `"Printer X does not have enough paper for this order (needs N sheets, M available above its K-sheet reserve). Please try a smaller job or another printing point."` | 400 | The printer's loaded sheets, minus the sheets already owed by its paid-but-unprinted orders, cannot cover this order without dropping below its reserve. Counts **sheets**: a duplex job is half its page count (rounded up), plus one sheet for the serial banner. | Surface the message as-is — it names both numbers, so the user can see that a smaller job or fewer copies would go through. `M` is `0` when the tray is already at or below its reserve, which means *nothing* will fit until the shop refills; in that case steer the user to another printing point rather than to a smaller job. This is a printer-state failure, not a mistake in their request, so don't render it next to a form field. |
| `"Each uploaded file may appear only once in an order. Upload the file again to print a second variant of it."` | 400 | Same `fileProcessId` listed twice in `dto.prints`. `Print.fileProcessId` is `@unique` — one upload backs exactly one print, ever. | If a user wants two variants of the same document (e.g. color + B&W), have them upload it twice rather than referencing the same `fileProcessId` twice in one order. |
| `"FileProcess records not found: X, Y"` | 404 | One or more `fileProcessId`s in the order are absent or not owned by the caller (same 404-not-403 rule as elsewhere). | Re-run the upload flow / re-check `findMine` results before building the order — stale ids in client state, or an id belonging to a different session, both land here indistinguishably. |
| `"file is still processing"` | 400 | Order references a `FileProcess` whose worker job hasn't finished (`status !== 'DONE'`). | Poll `GET /file-process/status` (or `/:id`) until `status: 'DONE'` before enabling the "place order" button — don't let checkout be reachable while a file is still converting. |
| `"These files are already part of an order: X, Y. Upload again to order another copy."` | 400 | File already backs a `Print` row in *another* order (same `@unique` constraint, cross-order this time). | Same fix as the duplicate-in-one-order case — re-upload for another copy rather than reusing the id. |
| `"Failed to initiate payment session"` | 400 | The order row was created successfully but the aamarPay session call threw. The order **survives** in `AWAITING_PAYMENT` (unfulfillable, invisible to printers) rather than being rolled back. | Let the user retry — retrying calls `create` again and makes a **new** order; the failed one is orphaned but harmless. Don't try to "resume" the failed order id, there's no endpoint for that. |
| `"Each order may appear only once in a batch"` | 400 | Printer-side bulk status update (`POST` status-batch) lists the same order id twice. | Dedupe order ids before submitting a batch status update. |
| `"Some orders not found"` | 404 | Bulk status update references an order id that doesn't exist at all. | Refresh the printer's order list before batch-updating — stale client state. |
| `"You do not have permission to update orders: X, Y"` | 403 | Bulk status update includes an order that belongs to a different printer. **All-or-nothing** — the whole batch is refused, not just the offending ids. | Never mix orders from different printers in one batch call; if the UI allows selecting across printers, split into separate calls. |
| `"Orders are awaiting payment and cannot be updated: X, Y"` | 403 | Batch includes an order still in `AWAITING_PAYMENT` — unpaid orders can never be marked `PRINTED`/`SENT`. | Filter unpaid orders out of the printer's actionable-orders list client-side; they shouldn't be selectable for a status update at all. |
| `"Orders cannot move backwards: X (SENT → RECEIVED)"` | 400 | Batch tries to move an order to an earlier lifecycle stage (`AWAITING_PAYMENT → RECEIVED → PRINTED → SENT`, forward-only; equal ranks are allowed for idempotent retries). | Disable/hide status options in the UI that rank below the order's current status. |
| `"PrintOrder X not found"` | 404 | `GET /print-order/:id` on an id absent or not visible to the caller (owner, or the fulfilling printer with a paid order). | Standard 404 handling. |
| `"No printer connected to this user"` | 404 | Printer-only routes (`findPrinterOrders`, bulk status update) called by a user with no `Printer` row pointing `connectedUserId` at them. | Don't show the printer dashboard to a user who isn't actually connected as an operator — check role/connection status before routing to that UI. |

**Contract notes:** `POST /print-order` no longer accepts `userId`/`anonId` in the body (whitelist-rejected — see §1) and returns a new order in `AWAITING_PAYMENT`, not `RECEIVED`. Follow `gateway_url` to complete payment; don't treat the create response itself as "order placed." `GET /print-order/my-prints` no longer takes `?anonId=`.

---

## 5. Payments (`/api/payments`)

| Message | Status | Fires when | Frontend fix |
|---|---|---|---|
| `"Print order not found"` | 404 | `printOrderId` in `POST /payments/init` doesn't exist or isn't visible to the caller (owner-scoped since #7). | Only ever call this right after creating the order in the same session — don't let a user pay for an arbitrary/stale order id. |
| `"Print order is not awaiting payment"` | 400 | Order already `RECEIVED`/`PRINTED`/`SENT` — a settled order can't have a second session opened against it. | Disable the "pay" action once the order is out of `AWAITING_PAYMENT`; if reached, redirect to the order's current status view instead of retrying payment. |
| `"Print order has no prints to charge for"` | 400 | Order somehow has zero `Print` rows. | Shouldn't be reachable from a normal flow — order creation requires at least one print. If seen, likely stale client state referencing a broken order; report with `requestId`. |
| `"Print order has no chargeable amount"` | 400 | Computed total is 0 (e.g. all prints cost nothing). | Same as above — a pricing edge case, worth reporting rather than silently retrying. |
| `"Payment kind X is not supported"` | 400 | `kind` isn't `'ONE_TIME'` — `'SUBSCRIPTION'` is explicitly rejected (there's no server-side price source for it). | Don't send `kind` at all unless it's `'ONE_TIME'`; drop any subscription-checkout code path, it's dead on the backend. |
| `"Payment amount does not match the order"` | 400 | `expectedAmount` sent by the caller disagrees with the server's own `resolveOrderAmount` computation — a deliberate cross-check, not a trust boundary (the server's number always wins when they *do* match). | This should only ever be triggered by a stale client-computed total. Recompute the price the same way the backend does (`sum(prints.cost) + platformFee`) or, better, don't send a client-computed amount at all if the DTO doesn't strictly require it — confirm current `InitiatePaymentDto` shape. |

**Contract notes:** `POST /payments/init` takes `printOrderId` only — `amount`/`currency` are rejected (whitelist, §1). `/payments/success`, `/fail`, `/cancel`, `/ipn` are gateway-facing, unauthenticated-by-design, and CSRF-exempt — a frontend should never call these directly except by following the `gateway_url` redirect.

---

## 6. Prints (`/api/print`)

| Message | Status | Fires when | Frontend fix |
|---|---|---|---|
| `"Sign in or supply an anonId to access prints"` | 403 | No identity (see §1's generic ownership row). | Same fix as the generic case — ensure the guest cookie/session exists. |
| `"Print X not found"` | 404 | Absent or not visible (owner, or printer fulfilling a paid order). | Standard 404 handling. |

**Contract notes:** `DELETE /print/:id` no longer exists — prints are only created/destroyed with their parent order. `GET /print` requires `PT_R`; list a user's own prints via `GET /print/mine`.

---

## 7. Cost / print-options validation (`src/lib/cost.ts`)

Surfaces through `POST /print-order` (and anywhere pricing is computed) as a 400 with one of these messages:

| Message | Fires when | Frontend fix |
|---|---|---|
| `"copies must be a positive integer"` (or `totalPages`) | Non-integer or `< 1` value for a field expected to be a positive integer. | Validate numeric print-option inputs client-side before submit (integer, ≥ 1). |
| `"pageRange is required when printPages is CUSTOM"` | `printPages: 'CUSTOM'` selected but `pageRange` is empty. | Require the page-range input to be filled whenever "custom range" is selected in the UI; don't allow submit otherwise. |
| `"Invalid page range: \"X\""` | `pageRange` token doesn't parse as `N`, `N-M`, `N-`, or `-N`. | Validate the page-range syntax client-side (a simple regex matching those four forms) before submit. |
| `"Page range \"X\" selects no page of this N-page document"` | Range is syntactically valid but out of bounds for the actual document (e.g. `50-60` on a 10-page file), or starts at `0` (`0-5` is rejected, not read as index -1). | Clamp the max value the range picker allows to the file's actual `totalPages` (from the `FileProcess` status), and don't allow a start of `0` — pages are 1-indexed in the range syntax. |
| `"pagesPerSlide must be at most 16"` | N-up layout value over the cap. | Clamp the pages-per-slide selector to 1–16. |
| `"Unsupported print options: printColor=\"X\", sides=\"Y\""` | Combination not in the rate card (only `B_W`/`COLOR` × `SINGLE_SIDED`/`DOUBLE_SIDED` exist today). | Restrict the print-color/sides selectors to the four supported combinations — there's no server support for anything else yet. |
| `"Unsupported printPages: \"X\""` | `printPages` isn't `ALL` or `CUSTOM`. | Restrict the print-pages selector to those two values. |

---

## 8. Admin / catalogue endpoints (users, RBAC, printers, locations)

These are internal/admin surfaces, not customer-facing, but listed for completeness:

| Message | Status | Where |
|---|---|---|
| `"Email already exists"` | 409 | `user.service.ts` — create/update with a duplicate email. |
| `"User with ID X not found"` | 404 | `user.service.ts` |
| `"Permission with code X already exists"` / `"Permission with ID X not found"` | 409 / 404 | `rbac/permission/permission.service.ts` |
| `"Printing Point with ID X not found"` / `"...with name X already exists"` | 404 / 409 | `location/printing-point/printing-point.service.ts` |
| `"Varsity with ID X not found"` / `"...with name X already exists"` | 404 / 409 | `location/varsity/varsity.service.ts` |
| `"Printer with ID X not found"` | 404 | `printer/printer.service.ts` |
| `"Printer unique constraint violation"` / `"...(printingPointId or connectedUserId)"` | 409 | `printer/printer.service.ts` — a printing point or connected user can only back one `Printer` row. |
| `"User with ID X not found"` (as `connectedUserId`/`printingPointId` reference) | 404 | `printer/printer.service.ts` — creating/updating a printer with a foreign id that doesn't exist. |

Frontend fix for all of the above: standard create/update form validation — surface the 409s as field-level "already in use" errors and 404s as "selected reference no longer exists, refresh and retry."

---

## How to extend this file

New error messages should be added here when they represent a **deliberate**
rejection (a thrown `HttpException` with a clear cause), not for the generic
500/Prisma fallbacks in §1, which cover everything else by construction. Grep
for the pattern below to find any new ones added since this file was last
updated:

```
throw new (BadRequestException|NotFoundException|ForbiddenException|UnauthorizedException|ConflictException)\(
```

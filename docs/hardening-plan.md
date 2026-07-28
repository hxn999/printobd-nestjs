# Production hardening & test plan

Audit of `printobd-nestjs` @ `b6212b2`. Findings are grouped by severity; each has
the concrete file and the fix. Nothing in here has been changed yet.

---

## P0 — exploitable today, money or data at risk

### 1. ✅ FIXED — `file-process` controller has no auth at all
`src/printing/file-process/file-process.controller.ts` — no `@UseGuards`, no ownership check.
- `POST /file-process` — anyone uploads to R2 (your bill, your storage, your PDF worker).
- `GET /file-process` — paginated dump of **every** row incl. `fileUrl` for all users.
- `POST /file-process/status` with arbitrary `fileProcessIds[]` — enumerate every uploaded document URL.
- `GET/PATCH/DELETE /file-process/:id` — read/modify/delete anyone's record.

**Fix applied.** The table had no owner column at all (`FileProcess` carried only `anonId`), so an
authenticated upload was literally unowned — that had to be fixed first:

- `prisma/schema.prisma` — `FileProcess.userId Int?` + `User` relation, `fileName`, indexes on
  `userId`/`anonId`. Migration `20260728010000_file_process_owner`, additive only (nullable columns,
  indexes, FK) so the previous image still runs against it and the deploy stays rollback-safe.
- `src/common/owner-context.ts` + `src/common/decorators/owner.decorator.ts` — one `@Owner()`
  decorator is now the *only* place an identity is sourced: `userId` from `request.user` (guard-verified
  JWT only), `anonId` from cookie then query. A request body is never consulted. Isolating it here
  means #7's guest-session hardening is a one-file change.
- `file-process.service.ts` — `ownerFilter()` is ANDed into every read/write. Authenticated callers
  match on `userId`; guests match on `{ userId: null, anonId }`, so a guest who learns an anonId cannot
  reach rows since claimed by an account. **No identity throws `ForbiddenException` — there is no code
  path that runs an unfiltered query.** Foreign ids 404 rather than 403 (no existence oracle).
  `findManyByIds` silently drops unowned ids for the same reason. Page size clamped to 100.
- `file-process.controller.ts` — `PublicAuthGuard` on the owner-scoped routes; the cross-tenant
  `GET /file-process` is now `AuthGuard + RequirePermissionGuard` behind the new `FP_R` code
  (seeded). Added `GET /file-process/mine`. Removed `PATCH /:id`, which passed `{}` — a
  write-shaped read with no purpose. `ParseIntPipe` on id params.
- `dto/file-process-status.dto.ts` — `@IsInt`/`@Min(1)`/`@ArrayMaxSize(100)`/`@ArrayNotEmpty`.
- `prisma/seed.ts` — `FP_R/W/RW`, plus `skipDuplicates: true` so the seed is re-runnable (it would
  have failed on P2002 the second time; partial credit against #43).

Test: `file-process.service.spec.ts` replaced its "should be defined" stub with 11 assertions on the
`where` clause Prisma actually receives — the clause *is* the control. Typecheck clean, 26/26 suites pass.

**Found while fixing:** `multerConfig` in `src/lib/multer.ts` is dead code — `FileInterceptor('file')`
is called with no options and there is no `MulterModule.register`, so **there is currently no upload
size limit and no type filter whatsoever**. Promoted into #3, which is where the key-sanitisation and
content-validation work lands.

### 2. ✅ FIXED (code) — Uploaded documents are world-readable, forever
`src/r2/r2.service.ts` returned `${R2_PUBLIC_URL}/${key}`; key is `uploads/<uuid>-<originalname>`.
Objects were public and never expired. Combined with #1 the whole corpus of customer documents was
enumerable and downloadable.

> ⚠️ **MANUAL STEP STILL OUTSTANDING.** The code no longer creates or hands out durable public
> links, but **public access on the R2 bucket must be switched off in the Cloudflare dashboard**
> (unbind the `r2.dev` domain / any custom public domain). Until that is done, every object uploaded
> before this change stays readable by anyone holding or guessing its URL. Treat previously-issued
> URLs as leaked. Noted at the top of `r2.service.ts` too.

**Fix applied.**
- `prisma/schema.prisma` — `FileProcess.fileKey` (the R2 object key) is now the authoritative
  reference. `fileUrl` is nullable, legacy, and no longer written. Migration
  `20260728020000_file_process_private_object_key` adds the column, drops the NOT NULL, and
  best-effort backfills `fileKey` from existing URLs by slicing at `/uploads/`. Its rollback caveat
  (rows created by the new image have `fileUrl = NULL`) is documented in the migration — this is the
  expand half of expand/contract; dropping `fileUrl` waits for a later release.
- `src/r2/r2.client.ts` (new) — framework-free R2 access shared by the API and the standalone worker,
  which has no Nest injector. `getR2ObjectBuffer(key)` reads bytes **with credentials**, so the worker
  keeps working once public access is off.
- `src/r2/r2.service.ts` — `uploadFile` now returns the **key, not a URL**; there is deliberately no
  method left that produces a durable link. `getSignedDownloadUrl(key, ttl=300s)` mints a presigned
  GET. Its docblock states plainly that it authorises nothing, so a future caller cannot mistake it
  for an access check.
- `file-process.service.ts` — new `getDownloadUrl(id, owner)` resolves entitlement *before* signing
  anything, and is the only way to obtain a link. `create` no longer returns any URL.
- `processor.ts` — the worker prefers `fileKey` and reads via the S3 API; the `fileUrl` fetch remains
  only for jobs enqueued before this release. It now logs the **object key, never a presigned URL** —
  a signed URL in a log line is a bearer credential for the document.
- Dependency: added `@aws-sdk/s3-request-presigner`, and pinned it and `@aws-sdk/client-s3` to the
  same `3.1096.0`. The default install produced a version skew that fails typecheck with
  *"separate declarations of a private property 'handlers'"* — worth knowing before the next SDK bump.

**Regression caught and fixed in the same pass:** #1's owner scoping silently broke *printers*. A shop
needs to download the file to print it, and `/file-process/:id` had been public, so scoping it to the
owner would have blocked fulfilment. `getDownloadUrl` therefore authorises **two** parties and nothing
else: the owner, or the user operating the printer for an order containing that file **whose payment
succeeded** — checked against the DB, mirroring the filter in `findPrinterOrders`.

Test: 13 further assertions in `file-process.service.spec.ts` covering owner allow, signed-in stranger
deny, guest anonId mismatch deny, guest denied on a row since claimed by an account, printer-with-paid-order
allow (asserting the `payments: { some: { status: 'SUCCESS' } }` clause is actually present), identical
404 for missing vs unauthorised, and the legacy-URL fallback. Typecheck clean, 26/26 suites, 69 tests pass.

**Client contract change — the frontend needs updating:** `POST /file-process` no longer returns
`fileUrl`. Callers fetch `GET /file-process/:id/download-url` when they need to read a file and use the
returned URL within 5 minutes.

Not done here, deliberately: presigned **PUT** (so bytes never transit the API). It is a separate
frontend change and does not affect the confidentiality hole; tracked as a follow-up under #37.

### 3. ✅ FIXED — `originalname` flows unsanitized into the R2 object key
`file-process.service.ts:20` — `uploads/${jobId}-${file.originalname}`. Filename fully
attacker-controlled: `../`, newlines, unicode, 1000-char names → key injection into other prefixes.
Also no `if (!file)` guard → `file.originalname` threw a 500 when the part was missing.

**And the limits everyone assumed were in place were not.** `multerConfig` in `src/lib/multer.ts` was
exported and never referenced — `FileInterceptor('file')` took no options and there was no
`MulterModule.register`. So the endpoint had **no size limit and no type filter at all**: any size,
any type. That was the more serious half of this finding.

**Fix applied.**
- `src/printing/file-process/upload-validation.ts` (new) — three deliberately separate concerns:
  `resolveUploadExtension` (allowlist; only the **final** extension counts, so `invoice.pdf.exe` is
  refused rather than read as a PDF), `assertContentMatchesExtension` (magic bytes for all 18 formats,
  incl. ZIP-container and OLE2 Office, and WEBP requiring *both* its RIFF and WEBP markers), and
  `sanitizeUploadFilename` (display name only).
- `file-process.service.ts` — the key is now `uploads/<uuid><ext>`, built **only** from a
  server-generated UUID and an allowlisted extension. Extension and content are both checked *before*
  the R2 PUT, so a rejected file never reaches storage. `originalname` survives solely as a sanitised
  display name.
- `sanitizeUploadFilename` strips both path separators, C0/C1 controls (incl. the CR/LF that would let
  a filename forge log lines), Unicode bidi overrides (`‮` makes `fdp.exe` render as `exe.pdf`),
  and leading dots; caps at 200 chars; falls back to `upload`. Implemented as a codepoint filter rather
  than a regex literal — explicit about what it drops, and nothing to mis-escape.
- `src/lib/multer.ts` — rewritten and **actually wired** at the interceptor. Size limit from
  `MAX_UPLOAD_MB` (default 25 MB, not the 5 MB the dead file claimed — printing jobs are routinely
  bigger), plus `files: 1`, `fields`, `fieldNameSize` caps so multer bounds what it buffers before any
  of our code runs. `fileFilter` is the cheap filename pass; the real check is the magic-byte one,
  because multer runs `fileFilter` before the buffer exists.
- The allowlist matches what the worker can actually process (`getFileType` in processor.ts): PDF, 8
  image types, 9 Office types. Deliberately **wider** than the dead config's 4 — narrowing to those
  would have broken office and webp uploads that work today.
- `MAX_UPLOAD_MB` added to `OPTIONAL_NUMERIC` in `env.validation.ts` and to all three env files.

Tests: `upload-validation.spec.ts` (new, 42 cases) covers traversal, double extensions, case
variations, SVG/zip/executable rejection, ELF-renamed-to-PDF, short and empty buffers, the WEBP
both-markers rule, CR/LF log forging, NUL, bidi disguise, length cap, and the empty-name fallback.
Five more in `file-process.service.spec.ts` assert the key matches
`^uploads/<uuid>\.pdf$` for a `../../../etc/cron.d/evil.pdf` upload and that nothing reaches R2 when
validation fails. **The new content check immediately caught its own spec fixture** — the old
`Buffer.from('x')` masquerading as a PDF now fails, as it should. 27 suites, 115 tests pass.

Still open, tracked under #37: worker-side page-count caps, per-job CPU/time limits, and per-caller
upload quotas. A 25 MB PDF can still hold tens of thousands of pages.

### 4. ✅ FIXED — `print` controller has no auth at all
`src/printing/print/print.controller.ts` — `GET /`, `GET /:id`, `DELETE /:id`, no guard.

**Correction to the original finding:** the module was Nest CLI scaffold end to end — `PrintService`
returned strings (`"This action returns all print"`) and never touched Prisma, so the open routes
leaked nothing *yet*. The exposure was that the first person to implement them would have done so
behind no guard, on a model holding per-line-item **cost** and the join to the customer's document.
Fixed by implementing the module properly rather than bolting guards onto stubs.

**Fix applied.**
- `print.service.ts` — real Prisma reads, every one owner-scoped. `Print` has no owner column; the
  owner is the parent `PrintOrder`, so `ownerFilter()` reaches through `printOrder` (`userId` for an
  account, `{ userId: null, anonId }` for a guest, same claimed-row rule as #1). No identity throws
  `ForbiddenException`. Page size clamped to 100; foreign ids 404 rather than 403.
- `findOne` also admits the shop fulfilling the job — printer of the order **and** a `SUCCESS`
  payment — the same clause as `findPrinterOrders` and `isPrinterForFile`, so the three stay
  consistent. A guest gets no printer path at all.
- The `fileProcess` join is an explicit narrow `select`: **never `fileKey` or `fileUrl`.** Reading
  bytes stays `GET /file-process/:id/download-url`, which authorises before it signs (#2).
- `print.controller.ts` — read-only. `GET /print` is `AuthGuard + RequirePermissionGuard` behind
  `PT_R` (already seeded); `GET /print/mine` and `GET /print/:id` are `PublicAuthGuard` + `@Owner()`;
  `ParseIntPipe` on the id param. **`DELETE /:id` removed**, along with the commented-out
  `POST`/`PATCH`: prints are created and destroyed only with their parent order, so a standalone
  write would let a caller drop a line item — and therefore the price — from an order that may
  already be paid. Deleted the unreferenced `dto/` and `entities/` scaffolds (`CreatePrintDto {}`,
  `UpdatePrintDto = PartialType`) so no mass-assignment shape is left lying around.
- `print.module.ts` — imports `PrismaModule`.

Tests: `print.service.spec.ts` replaced its "should be defined" stub with 11 assertions on the `where`
clause Prisma receives (no-identity refusal, user scoping, guest `userId: null` rule, printer OR-branch
present for users and absent for guests, 404 on an invisible row, limit clamp, and that the select
carries no object key). `print.controller.spec.ts` enumerates the handlers off the prototype and
asserts each one declares a guard — so a *newly added* unguarded route fails the test. 27 suites,
132 tests pass; typecheck clean.

**Client contract change:** `DELETE /print/:id` is gone (it never did anything), and `GET /print` now
requires `PT_R`. Clients listing a user's own prints call `GET /print/mine`.

### 5. ✅ FIXED — Payment can be skipped entirely
`print-order.service.ts` created the order with `status: 'RECEIVED'` **before** the payment session
existed — and `RECEIVED` is exactly what a successful payment sets it to. A client that ignored
`gateway_page_url` got a fulfillable order for free. The status column carried no information at all.

**Fix applied.**
- `prisma/schema.prisma` — `AWAITING_PAYMENT` added to `PrintOrderStatus` and made the column default.
- `print-order.service.ts` — `create` writes `AWAITING_PAYMENT`. `PaymentsService.validateAndFinalize`
  is now the **only** writer of `AWAITING_PAYMENT → RECEIVED`, and only after the server-to-server
  verification; a comment there says so, since the value of this fix is that the transition stays in
  one place.
- `findPrinterOrders` — `status: { not: 'AWAITING_PAYMENT' }` **in addition to** the existing
  `payments: { some: { status: 'SUCCESS' } }`. Redundant by construction: two independent conditions
  must both fail before an unpaid job reaches a shop.
- `updateStatuses` — now selects `status` and refuses the batch (all-or-nothing, like the existing
  ownership check) if any order is `AWAITING_PAYMENT`. Without this a printer could walk an unpaid
  order straight to `PRINTED`; the DTO enum blocked naming the state, not leaving it.
- `dto/update-order-status.dto.ts` — the local enum deliberately omits `AWAITING_PAYMENT`, now
  documented as load-bearing so nobody adds it "for completeness".

**Two migrations, deliberately:** Postgres will not let a newly added enum value be *used* in the same
transaction that adds it, and Prisma wraps each migration file in one transaction.
`20260728030000_print_order_awaiting_payment_status` does nothing but `ALTER TYPE ... ADD VALUE`;
`20260728040000_print_order_default_awaiting_payment` sets the default and backfills. Merging them
fails on a fresh `migrate deploy` with *"unsafe use of new value of enum type"* — worth knowing before
the next enum change. The backfill moves `RECEIVED` rows with no `SUCCESS` payment to
`AWAITING_PAYMENT`, and is scoped to `RECEIVED` only: `PRINTED`/`SENT` orders were fulfilled whatever
the payment record says. Rollback-safe per #42 — the previous image writes `'RECEIVED'` explicitly
rather than relying on the default, so it keeps working against the new schema.

Test: `print-order.service.spec.ts` replaced its "should be defined" stub with 10 assertions — create
writes `AWAITING_PAYMENT` and never `RECEIVED`, the gateway url still comes back, a failed payment
session fails the request, the printer `where` carries both gating clauses, an unpaid order in a batch
blocks every update in it (asserting `printOrder.update` is not called at all), another printer's
orders are still refused, and the DTO enum has no `AWAITING_PAYMENT` member. Typecheck clean, 27
suites, 141 tests pass.

**Client contract change:** `POST /print-order` now returns an order in `AWAITING_PAYMENT`. A frontend
reading `status` as "accepted" must instead follow `gateway_page_url` to completion; the order only
becomes visible to the printer after the payment callback verifies.

Not done here: #6 (client dictates the amount) and #7 (ownership from the request body) are the
remaining ways to get a cheap or misattributed order — the state machine is fixed, the price and the
owner are not. *(Both have since been fixed.)*

### 6. ✅ FIXED — Client dictates the amount it pays
`POST /payments/init` is public and takes `amount` from the body (`InitiatePaymentDto`), unbound to
any order. Pay 1 BDT, get a session. Separately, `createPaymentSession` trusts the caller's `amount`
even when `printOrderId` is present (`payments.service.ts:41` only recomputes when `amount` is falsy).

**Fix applied.**
- `dto/initiatePaymentDto.ts` — `amount` and `currency` are gone; `printOrderId` (`@IsInt`/`@Min(1)`)
  takes their place. **Every session is now bound to an order**, which is what makes a server-side
  price possible at all — the old DTO had no order to price from, so the number *had* to come from
  the client. `currency` went with it: the amount is computed in Tk, so letting a caller name the
  currency is the same bug in a different unit. It is a module constant (`CURRENCY = 'BDT'`) now.
- `payments.service.ts` — new private `resolveOrderAmount(printOrderId)` is the **only** place an
  amount is produced: `sum(prints.cost) + order.platformFee`, read from the persisted rows. It also
  refuses an order that is not `AWAITING_PAYMENT`, so a settled order cannot have a second session
  minted against it, and refuses an order with no line items (previously that priced at 0).
- `createPaymentSession` — `amount` param renamed to **`expectedAmount`** and demoted to a
  cross-check: the charged amount is always `resolveOrderAmount`'s, and a caller whose number
  disagrees gets a `BadRequestException` rather than either value being trusted. The rename is the
  point — a param named `amount` invites the next caller to think it sets the price.
- `kind: 'SUBSCRIPTION'` is now rejected outright. There is no server-side price source for a
  subscription, so honouring it would mean falling back to a caller-supplied number — exactly this
  finding. Nothing called it; the branch only ever produced a `desc: 'Subscription'` string.
- `print-order.service.ts` — passes `expectedAmount` instead of `amount`. **A real drift found while
  wiring the cross-check:** it summed the *unrounded* per-print costs while persisting
  `Math.round(cost)` per print, so the charged total could differ from the sum of the stored line
  items by a fraction of a Tk per print. It now sums the same rounded values the DB holds, so the
  two pricing paths agree exactly and the cross-check is meaningful rather than tolerance-based.

Test: `payments.service.spec.ts` replaced its "should be defined" stub with 11 assertions on the
amount that reaches the `paymentTransaction` row *and* the gateway post body — order-derived pricing,
a caller claiming 1 Tk rejected with no row written and no session opened, the platform fee applied
exactly once, currency forced to BDT, unknown order 404, settled order refused, empty order refused,
subscription refused before any DB read, and a metadata-level assertion that the public DTO declares
no `amount`/`currency` (so re-adding either field fails the test). Typecheck clean, 27 suites, 151
tests pass.

**Client contract change:** `POST /payments/init` now takes `printOrderId` and **rejects** `amount`
and `currency`. Callers create the order first and initiate payment against it.

*(Since closed under #7: the route no longer opens a session for an order the caller does not own.
And under #8: the ±1.0 Tk tolerance is now applied against the gateway's own record, never the
request body.)*

### 7. ✅ FIXED — Order ownership is taken from the request body
`CreatePrintOrderDto.userId` / `.anonId` are client-supplied and written straight to the row
(`print-order.service.ts` step 3). Attach orders to any `userId`. And `GET /print-order/my-prints?anonId=`
has no guard at all — guess/brute an `anonId` and read someone's orders, prints and file URLs.
`GET /print-order` (findAll) and `GET /print-order/:id` are ungated too.

**Fix applied.** The guest identity itself was the root of this one: as long as `anonId` is a value the
*client* names, every route that honours it is spoofable, and #1/#4 had already isolated the identity
source in `@Owner()` precisely so this could be fixed in one place.

- `src/common/guest-session.ts` (new) — an anonId is now **minted server-side** from 32 bytes of
  CSPRNG entropy (43 base64url chars) and lives only in an **httpOnly** cookie: script cannot read it,
  and it never appears in a URL, an access log or a `Referer`. `isServerIssuedAnonId` gates on that
  shape. It cannot prove a cookie came from us — a cookie is attacker-settable — and it is not meant
  to: what it does is force an attacker to produce a specific 256-bit string instead of walking a
  short or sequential id space. Rejecting the old shape is also what retires the legacy ids.
- `src/common/guest-session.middleware.ts` (new) — issues the session before guards run, so a
  brand-new visitor's *first* upload works without a round trip. It writes the id back onto
  `req.cookies` as well as into the response: without that, a first-time create would be stored under
  an id the client is never told about. Applied only to `file-process`/`print`/`print-order`/`payments`
  in `app.module.ts` — there is no reason to hand a tracking cookie to callers of `/health`.
- `owner.decorator.ts` — the `?anonId=` fallback is **deleted**. That fallback was the vulnerability:
  a value a caller can put in a URL is a value a caller can put *someone else's* value into.
- `main.ts` — `cookieParser()` moved to the first middleware, since the guest session and every
  cookie-reading guard depend on `req.cookies` being populated.
- `dto/create-print-order.dto.ts` — `userId` and `anonId` **removed**, with the reason recorded in the
  docblock so they are not re-added "for convenience".
- `print-order.service.ts` — `ownerFilter`/`ownershipToStamp`/`visibleFilter` mirroring
  `FileProcessService` and `PrintService`, so the four scoping rules cannot drift. `findByAnonId` is
  replaced by `findMine(owner)`; `findOne` takes an owner and admits the printer of a **paid** order
  (same clause as `findPrinterOrders`), 404 not 403; `findAll` clamps page size to 100. No identity
  throws `ForbiddenException` — there is no unfiltered path.
- `print-order.controller.ts` — `create`/`my-prints`/`:id` are `PublicAuthGuard` + `@Owner()`;
  `GET /print-order` is `AuthGuard + RequirePermissionGuard` behind `PO_R` (already seeded);
  `ParseIntPipe` on the id param.

**Found while fixing — a caller could build an order from someone else's document.** `create` looked
up the `fileProcessId`s completely unscoped, so a stranger's file could be pulled into your order:
their page count, their price, and a printer-side path to their document. The lookup is now
owner-scoped, and returns the same 404 for "absent" and "not yours". The same edit fixed a latent bug:
the found-vs-requested count was compared against the raw id list, so **two prints of the same file
looked like a missing record**; it compares against the distinct set now.

**#6's loose end closed at the same time.** `POST /payments/init` is public and priced correctly, but
would open a session against *any* order id — enumerating another customer's total and their gateway
page. `resolveOrderAmount` now takes the owner and 404s an order the session does not own.
`createPaymentSession`'s `userId` parameter is gone in favour of `owner`: a caller-named user id is
exactly this finding, and it was silently `undefined` anyway — the controller passed `req.user.sub`
while the JWT payload carries `id`, so **no `paymentTransaction` row ever recorded its user**.

Tests: `guest-session.spec.ts` (new, 21 cases) on entropy, uniqueness, the rejected shapes
(UUID, sequential, padded, path separator, CRLF, off-by-one length), httpOnly in every environment,
`COOKIE_DOMAIN`-driven domain, and the middleware's issue/keep/replace behaviour.
`owner.decorator.spec.ts` (new, 6 cases) pulls the decorator's factory out of route metadata and
asserts `?anonId=` and the request body are both ignored. `print-order.service.spec.ts` adds 13
assertions (session stamped over a body that smuggles `userId`/`anonId`, no-identity refusal before
any DB call, the file lookup's exact `where`, foreign file 404, duplicate fileProcessIds accepted,
`findMine`/`findOne` clauses, limit clamp, guest gets no printer branch, DTO declares neither owner
field). `print-order.controller.spec.ts` replaced its "should be defined" stub with the same
route-enumeration guard as `print.controller.spec.ts`. `payments.service.spec.ts` adds 6 on order
ownership. Typecheck clean, 29 suites, 215 tests pass.

**Client contract changes:**
- `POST /print-order` no longer accepts `userId`/`anonId`; ownership comes from the session. Requests
  must be sent with `credentials: 'include'` so the guest cookie travels.
- `GET /print-order/my-prints?anonId=…` → `GET /print-order/my-prints` (no parameter).
- `GET /print-order` now requires `PO_R`; `GET /print-order/:id` returns 404 for orders that are not
  the caller's.
- **Existing guest sessions are dropped.** Client-generated anonIds no longer validate, so a guest's
  in-flight cart from before this release is not reachable. Deliberate: honouring them would leave the
  guessable path open for as long as any browser held one. Signed-in users are unaffected.

### 8. ✅ FIXED — Payment verification falls back to the attacker's request body
`payments.service.ts:139-147`:
```ts
try { verified = await this.aamarpay.searchTransaction(...) }
catch (e) { this.logger.error(...) }      // swallowed
const source = verified || payload;       // ← payload is the POST body
```
Any HTTP error, timeout, DNS blip, or expired/misconfigured `AAMARPAY_SEARCH_URL` and the code
happily trusts an unauthenticated POST. Then anyone who knows a `tran_id` can `POST /payments/ipn`
with `pay_status=successful` and the correct amount → order marked paid. The gateway also sends no
signature that is checked anywhere.

**Fix applied.** The callback body is now a *notification*: it says which transaction to go and check
and is read for nothing else. A forged one achieves only that we ask aamarPay a question we would
have asked anyway.

- `payments.service.ts` — `verifyWithGateway()` returns a discriminated
  `VERIFIED | UNAVAILABLE`. Transport error, timeout, HTTP error, non-JSON body, a non-object body,
  and a body carrying no `mer_txnid` all become **`UNAVAILABLE`** — which means *"we do not know"*, not
  *"not paid"*. Collapsing those two is the whole of this finding.
- `settleFromGateway()` reads `source` — the verified record — and never `payload`. The
  `source.mer_txnid || payload.tran_id` fallback is gone with it: a verified record naming a different
  transaction is a mismatch, not something to paper over. Authoritative columns (`valId`,
  `bankTranId`, `cardType`, `storeAmount`, `riskLevel`, `riskTitle`) are written from the verified
  record only; the raw body reaches `callbackPayload` and stops there.
- `holdUnverified()` — the fail-closed path. The `update` it issues **carries no `status` key at
  all**, so there is nothing to set by accident; it records the reason and an attempt count under
  `meta.verification` (no migration needed — `meta` is already `Json`).
- `aamarpay.provider.ts` — `searchTransaction` now has a **10 s timeout** (`AbortSignal.timeout`);
  an unbounded `fetch` would have hung the callback request until the gateway's own TCP timeout. It
  also parses the body itself so an HTML error page or bare string throws with a readable reason
  instead of a generic `SyntaxError`.

**The retry is part of the fix, not an extra.** Failing closed strands a customer who genuinely paid
whenever the gateway blips — a 30-second outage would leave a paid order permanently unfulfillable,
which is a worse bug than the one being fixed if left there. So:
- `payment-verification.queue.ts` + `payment-verification.processor.ts` (new) — a BullMQ queue with
  7 attempts on exponential backoff (~1 h of cover). `reconcile(tranId)` re-runs the same
  verify-then-decide path **with no callback body at all** and *throws* while the outcome is unknown,
  which is what makes BullMQ back off. `removeOnFail: false`: a transaction that exhausts its
  attempts is a real customer whose money may have moved, and the dead job is the record saying so.
- Unlike `file-process`, this queue is consumed **in the API process** — the work is one HTTP GET and
  one row update, and it needs the service that owns the `AWAITING_PAYMENT → RECEIVED` transition.
- A failed enqueue (Redis down) is logged, not thrown: a 500 on the gateway's callback would just
  make aamarPay retry, and the transaction is already marked as needing attention.

**Two latent bugs found while rewriting the decision:**
1. `Number(source.amount || 0)` turned a *missing* amount into `0`, which then failed the tolerance
   check and marked a real transaction **INVALID**. A missing amount is a gap in the evidence — it
   now holds instead.
2. `let finalStatus = 'FAILED'` meant any status the code did not recognise silently killed a payment
   that was still in flight. `PENDING`/`processing`/unrecognised are now distinct from `FAILED` and
   hold for retry; only `failed` is `FAILED`.

**On the signature sub-item:** aamarPay's callback carries no signature or HMAC to verify — the
signature key is a request credential for their API, not a response MAC. Rather than ship a check
that an attacker defeats by omitting a field, the design was made not to need one: the body decides
nothing, which is strictly stronger than authenticating a body that is then trusted. Worth knowing if
the gateway ever adds one.

Test: 27 assertions in `payments.service.spec.ts`, including the one the plan calls the most important
in the repo — *forged IPN with the correct `tran_id`, correct amount and `pay_status=successful`,
verification unavailable → nothing settles*, asserted as "the update contains no `status` key" and
"`printOrder.update` was never called". Also: timeout and throw variants, `{}`/`null`/string/array
responses, evidence stored with the hold reason, retry queued with a dedup `jobId`, Redis-down
tolerated, gateway `Failed` beating a callback that claims success, `valId` taken from the verified
record and not the attacker's, tran-id mismatch and 2 Tk shortfall → `INVALID`, 0.5 Tk accepted (the
deliberate tolerance), absent amount held, pending/processing/unknown held, both `cancelled`
spellings, `status_code: '2'`, replay of a `SUCCESS` transaction hitting neither the gateway nor the
DB, unknown `tran_id` writing nothing, and the four `reconcile` behaviours. Typecheck clean, 29
suites, 243 tests pass.

*(#9 — the last route that moved a transaction on an unverified request — has since been fixed on
top of this path.)*

### 9. ✅ FIXED — `/payments/fail` and `/payments/cancel` write state with zero verification
Unauthenticated, no server-side check: `POST /payments/fail` with a known `tran_id` flips a real
paid transaction to `FAILED` (`handleFailed` → `updatePaymentFromPayload`), and `valId`/`bankTranId`/
`riskLevel` are taken verbatim from the body. Sabotage / audit-record poisoning.

**Fix applied.** `/success`, `/fail`, `/cancel` and `/ipn` are four unauthenticated URLs anyone can
POST to, so *which one was hit* is a hint about the redirect and nothing more. All four now run the
same verify-then-decide path from #8.

- `payments.service.ts` — `updatePaymentFromPayload`, `handleFailed` and `handleCancelled` are
  **deleted**. `updatePaymentFromPayload` was the mechanism: it took `status` from its caller and
  `valId`/`bankTranId`/`cardType`/`storeAmount`/`riskLevel`/`riskTitle` verbatim from the POST body.
  There is deliberately **no "apply this status" method left on the service** — a comment in its place
  says why, and a test asserts none of the three names comes back.
- `payments.controller.ts` — one private `settleAndRedirect(body, res, fallbackStatus)` behind all
  three browser-facing routes. It calls `validateAndFinalize`, so the gateway decides; the route only
  picks the word in the redirect URL. A verified success on `/fail` correctly redirects to success:
  the gateway's record outranks the URL the browser happened to land on.
- "Never let a callback move a `SUCCESS` transaction" is already structural — `settleFromGateway`
  returns *Already processed* for a settled transaction without so much as a gateway call — and the
  replay test from #8 covers it.
- Two things fixed in passing: `result.message` went into the redirect URL unescaped (it now contains
  spaces, e.g. *Payment verification unavailable*), and `tran_id` came from the body straight into the
  query string. Both are `encodeURIComponent`'d.

**Consequence worth knowing:** `/fail` and `/cancel` previously made no outbound call; they now cost
one gateway lookup each. Where aamarPay has no record of an abandoned checkout, the transaction holds
in `PENDING` and its reconciliation job dead-letters after ~1 h (#8) rather than being recorded as
`CANCELLED`. That is the honest state — we do not know it was cancelled, we only know an unauthenticated
POST said so — and it is unfulfillable and unpaid either way, so nothing is at risk beyond a tidier
table. Revisit if the dead-letter volume becomes noise.

Test: `payments.controller.spec.ts` replaced its "should be defined" stub with 9 assertions — all
three routes call `validateAndFinalize` with the flattened body, the removed service methods stay
removed, a verified success redirects as success from `/fail`, `/cancel` says cancelled to the browser
while recording nothing, an unavailable verification surfaces as a *reason* rather than a failure
state, `tran_id` and reason are escaped, no `tran_id` means no service call, and aamarPay's
single-element arrays are flattened. Typecheck clean, 29 suites, 253 tests pass.

### 10. ✅ FIXED — Committed live-looking gateway credentials with silent prod fallback
`aamarpay.provider.ts` hardcoded `aamarpaytest` / `dbb74894e82415a2f7ff0ec3a97e4183` /
`sandbox.aamarpay.com` as `||` fallbacks. A missing env var in prod means payments silently run
against sandbox — orders look paid, no money moves.

**Fix applied.** All four `AAMARPAY_*` getters (`storeId`, `signatureKey`, `baseUrl`, `searchUrl`)
in `aamarpay.provider.ts` are non-null reads with no `||` fallback. They were already in `REQUIRED`
in `env.validation.ts`, so a missing value now fails `validateEnv` at boot — the same fail-fast path
every other required key uses — instead of the process starting and quietly posting to sandbox.

> ⚠️ **MANUAL STEP STILL OUTSTANDING.** Deleting the fallback stops a *future* misconfiguration
> from running against sandbox silently; it does not invalidate a key that was already committed to
> git history. **Rotate `AAMARPAY_SIGNATURE_KEY` (and store ID if aamarPay allows) in the aamarPay
> dashboard** and update the prod env — treat the value that shipped in this repo's history as leaked,
> the same as any other committed secret (tracked alongside #38).

### 11. ✅ FIXED — Logout revokes *anybody's* refresh token
`auth.service.logout` splits the cookie and calls `refreshTokenService.revoke(idStr)`, which does
`update({ where: { id } })` with **no hash and no user check**. Send `Cookie: refresh_token=417.x`
and you log out user 417. Iterate → mass session denial.

**Fix applied.** The mechanism was a method that took an *id* — half a credential — so the fix is
that no such method exists any more.

- `refreshToken.service.ts` — `revoke(idStr)` is **deleted** and replaced by
  `revokeByCookieValue(cookieValue)`, which loads the record, `bcrypt.compare`s the raw half against
  the stored hash, and only then writes `revoked: true`. The id half must be digits only:
  `parseInt('417abc')` reads as `417`, so a regex gate comes before the parse.
- Absent ids run a comparison against a lazily-built throwaway hash before returning. Without it,
  "no such token" returns in microseconds while "wrong secret" costs a bcrypt round — enough to
  enumerate live token ids from response time alone. Built lazily rather than at construction so the
  ~60 ms hash never lands on the boot path.
- The method returns a boolean that `logout` deliberately **ignores**: cookies are cleared either
  way, so a caller cannot learn from the response whether the token it presented was real.
- `auth.service.ts` — passes the whole cookie value. The comment says not to split an id out here,
  since that line *is* the vulnerability.

**Note this is denial-of-service, not session theft** — the old code could end a session but never
mint one. That is why it sits below #8/#9 in impact, and it is still worth the same care: revoking a
session you cannot read is the cheapest possible way to lock every user out of the product.

Test: `refreshToken.service.spec.ts` (new, 9 cases) — matching secret revokes, **forged secret half
against a real id writes nothing** (asserting neither `update` nor `updateMany` is called, so the
reuse path is not triggered either), five malformed cookie shapes short-circuit before any DB read,
and the unknown-id path still runs a comparison. `auth.service.spec.ts` asserts logout forwards
`'42.secret'` and not `'42'`, plus a metadata check that no `revoke` method comes back on the
prototype. Typecheck clean, 31 suites, 270 tests pass.

### 12. ✅ FIXED — Hardcoded JWT secret fallback
`auth.module.ts` — `configService.get('JWT_SECRET') || 'your-default-jwt-secret-key-change-this-in-production'`.
`validateEnv` currently saves you, but any future refactor of the config module makes every token
forgeable by anyone reading this repo.

**Fix applied.**
- `auth.module.ts` — both `||` fallbacks gone; `JWT_SECRET` and `JWT_EXPIRATION_TIME` are
  `getOrThrow` reads. A fallback secret only ever fires in the situation where you least want it to
  — a misconfigured environment — and it silently produces an app that mints tokens anyone can forge.
- `env.validation.ts` — `JWT_SECRET` must be ≥ 32 characters (trimmed) and must not be one of a
  small banned set. The deleted fallback is **in this repo's git history**, so it is a published
  secret rather than a placeholder; the ban is case-insensitive.
- `.env.dev.example` / `.env.prod.example` — their placeholders were 30 and 28 characters, so
  copying either now fails the new length check at boot. Both lengthened, with an
  `openssl rand -hex 32` hint. `.env.test`'s value already passes.

Not treated as leaked: unlike #10, this default was never a *live* credential — no token signed with
it was ever accepted by anything but a misconfigured instance. If prod has ever run without
`JWT_SECRET` set, rotate it and every outstanding session goes with it.

Test: `env.validation.spec.ts` (new, 9 cases) — a valid config passes, missing secret throws naming
the key, 31 chars rejected and 32 accepted (the boundary), the exact `auth.module.ts` fallback
rejected, upper-cased variant rejected, whitespace-padded short value rejected, and multiple problems
reported in one throw. Typecheck clean, 31 suites, 270 tests pass.

---

## P1 — missing baseline controls

### 13. ✅ FIXED — No rate limiting anywhere
`@nestjs/throttler` was installed and never imported. Login brute force, password-reset flood,
refresh spam, and upload flood were all unmetered.

**Fix applied.**
- `app.module.ts` — `ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 100 }])` gives
  every route a 100 req/min baseline, wired globally via `{ provide: APP_GUARD, useClass:
  ThrottlerGuard }`.
- `auth.controller.ts` — `@Throttle({ default: { limit: 5, ttl: 60_000 } })` overrides the baseline
  down to 5/min on `login`, `forgot-password`, `reset-password`; `refresh` gets 20/min (used by every
  legitimate session on token expiry, so it needs more headroom than a credential-guessing route).
- `file-process.controller.ts` — `POST /file-process` (the upload route) gets 10/min.

Not done here: per-email limiting (only per-IP, which is what `ThrottlerGuard`'s default tracker
gives) and IPN-specific throttling — the payment callback routes stay off the throttler since a
verify-then-decide gateway retry (#8) already bounds their cost, and gating an aamarPay callback by
IP risks rate-limiting the gateway itself.

Test: full suite (31 suites, 270 tests) still passes with the guard active — no spec exceeds the new
limits within a single run. No dedicated throttler spec added yet; tracked under Tier 7 (429 after N
rapid logins).

### 14. ✅ FIXED — No helmet
Installed, never used. No HSTS, no `X-Content-Type-Options`, no frameguard.

**Fix applied.** `main.ts` — `app.use(helmet())`, placed immediately after `cookieParser()` and before
the `ValidationPipe`/CORS setup, so every response carries helmet's default header set.

### 15. ✅ FIXED — CSRF disabled
`csrf-csrf` was imported and the whole block left commented out. Every authenticated
route reads its identity from a cookie — `accessToken` for a signed-in user, `anonId`
for a guest (#7) — and `sameSite: 'lax'` mitigates a cross-site form POST but is not a
substitute for a real check: it depends on every client respecting it, and does nothing
for a cross-site GET that mutates state.

**Fix applied.**
- `src/common/csrf.ts` (new) — `doubleCsrf(...)` from `csrf-csrf`, double-submit pattern.
  `getSessionIdentifier` binds the token to whichever identity cookie the caller
  presents (`accessToken` → `anonId` → `''`), so a token minted before login, or under
  an accessToken that has since rotated on refresh, stops validating the instant the
  identity changes — this is the library's documented session-rotation guidance, not an
  edge case being tolerated.
- `main.ts` — `app.use(doubleCsrfProtection)` registered globally, after `cookieParser()`
  (needs `req.cookies`) and before the routes. The dead commented-out block is gone.
- `app.controller.ts` — `GET /csrf-token` returns `{ csrfToken }` via `generateCsrfToken`
  and sets the matching httpOnly cookie. Calling it is self-healing: `generateCsrfToken`
  reuses the existing cookie only if it still validates under the *current* identity, and
  silently mints a fresh one otherwise — so the frontend does not need to track whether
  its cached token is stale, only to call this endpoint on page load and after
  login/refresh/logout.
- `src/common/csrf.ts` — `skipCsrfProtection` exempts exactly `/payments/success`,
  `/payments/fail`, `/payments/cancel`, `/payments/ipn` (an **exact-match** `Set`, not a
  prefix check — a prefix check on `/payments/fail` would also have swallowed a future
  `/payments/failsafe`-shaped route, and a test now pins that). Those four are hit by
  aamarPay's redirect/callback, never by our own frontend's JS, so they can never carry a
  token we issued; exempting them isn't a hole because #8/#9 already treat every field in
  that body as untrusted and settle nothing without a server-to-server verification.
- `env.validation.ts` — `CSRF_SECRET` added to `REQUIRED`, same ≥32-character floor as
  `JWT_SECRET` (`MIN_SIGNING_SECRET_LENGTH`, now shared by both), and rejected outright if
  it equals `JWT_SECRET` — the two keys protect different things, and sharing one means a
  leak of either compromises both. `.env.dev.example` / `.env.prod.example` / `.env.test`
  each got a distinct placeholder.

**Client contract change:** the frontend must `GET /csrf-token` and echo the returned
value in an `x-csrf-token` header on every non-GET request, and re-fetch it after
login, `/auth/refresh`, and logout (each rotates the identity cookie the token is bound
to). A request without a valid token now gets `403 invalid csrf token`.

Test: `csrf.spec.ts` (new, 10 cases) — matching token+cookie accepted, no token
rejected, a token whose identity cookie changed underneath it rejected, safe methods
pass with no token, all four gateway callback paths exempted, a
`/payments/failsafe`-shaped path **not** exempted (the prefix-vs-exact-match
regression this would have been), and the self-healing re-issue after an identity
change. `env.validation.spec.ts` adds 5 more on `CSRF_SECRET`. Typecheck clean, 32
suites, 284 tests pass.

### 17. ✅ FIXED — `ValidationPipe` has no `whitelist`
Mass assignment: unknown body properties survived into services.

**Fix applied.** `main.ts` — the global `ValidationPipe` now sets `whitelist: true,
forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: false }`.
Unknown body properties are now rejected with a 400 rather than silently dropped or passed through,
which also means a DTO field that's used in a service but never given a `class-validator` decorator
would now fail closed — worth checking if a future 400 shows up on a request that "used to work".
Confirmed no existing DTO relies on an underclared field: typecheck clean, full suite (31 suites, 270
tests) passes unchanged.

### 16. ✅ FIXED — CORS fully open outside production
`callback(null, true)` for any origin *with credentials* whenever `NODE_ENV !== 'production'`, and
`!origin → allow` unconditionally. Any page on the internet could make a credentialed cross-origin
request against dev/staging and read the response — and a deploy that simply forgot to set
`NODE_ENV=production` would silently fall back to the same open policy in prod.

**Fix applied.** `main.ts` — the `if (process.env.NODE_ENV == 'production')` branch is gone; the
`allowedOrigins` allowlist check now runs unconditionally, in every environment. The no-origin
allowance (curl, server-to-server calls, mobile apps) stays: CORS only gates a browser reading a
cross-origin response via JS, which always carries an `Origin` header, so there was never an
attacker-reachable "no origin" path to close, and #15's CSRF token now covers the browser-credential
side of this independently of what CORS decides. `.env.dev.example` / `.env.prod.example` comments
updated to stop claiming dev is exempt.

Not added: a dedicated spec. `main.ts`'s CORS closure is inline in `bootstrap()`, not exported, so
this is an e2e/smoke-test concern rather than a unit one — tracked under Tier 7, alongside the
throttler check already deferred there for the same reason (#13).

### 18. ✅ FIXED — Password hash returned to API clients
`user.findAll` / `findOne` / `findByEmail` returned the full Prisma model, `password` included, to
whatever called them — `GET /user`, `GET /user/:id`, and anything built on `create`/`update` all sent
the hash back over the wire.

**Fix applied.**
- `prisma.service.ts` — the Prisma client is now constructed with `omit: { user: { password: true } }`,
  so every query on the model is password-free by default, at the source, rather than depending on
  each call site remembering an explicit `select`. `findAll`, `findOne`, `create`, `update`, `remove`
  needed no code changes at all — the omission just applies.
- `user.service.ts` — the two callers that legitimately need the hash opt back in per-query with
  `omit: { password: false }`: `findByEmail` (login's `bcrypt.compare`) and a new
  `findOneWithPassword` (change-password's). `findOneWithPassword` is deliberately **not** `findOne`
  with an extra flag — `findOne` is also what `GET /user/:id` returns straight to the client, and the
  split is what stops the password-bearing query and the client-facing one from ever being the same
  query again.
- `auth.service.ts` — `changePassword` now calls `findOneWithPassword`, which 404s on its own, so the
  redundant `if (!user) throw ...` in `changePassword` came out too.

Test: `user.service.spec.ts` replaced its "should be defined" stub with 5 assertions — `findByEmail`
and `findOneWithPassword` both pass `omit: { password: false }`; `findOneWithPassword` throws
`NotFoundException` rather than returning `undefined`.`password`; `findOne`/`findAll` (the
client-facing reads) pass no `omit` override at all, relying on the global default. Typecheck clean,
32 suites, 291 tests pass.

### 19. ✅ FIXED — User enumeration on login
`NotFoundException('User account does not exists!')` vs `NotAcceptableException('Wrong credentials!')`,
both re-thrown as `BadRequestException(error.message)` by the catch-all — so the distinguishing text
survived the rewrap. No timing equalisation either: an unknown email skipped `bcrypt.compare`
entirely, so the two paths were also distinguishable by response latency.

**Fix applied.**
- `auth.service.ts` — `login` now runs exactly one `bcrypt.compare`, always: against
  `foundUser?.password` when the account exists, against a lazily-built per-process dummy hash
  (mirroring `refreshToken.service.ts`'s `dummyHash()` from #11) when it doesn't. Unknown email and
  wrong password both fall through to the same `throw new UnauthorizedException('Invalid
  credentials')` — one status, one message, one code path, so there is nothing left to enumerate on
  either axis.
- The outer `catch` no longer flattens everything into `BadRequestException(error.message)`. A known
  `HttpException` (the `UnauthorizedException` above) is rethrown as-is, preserving its 401 and its
  already-safe message; anything else is logged server-side and surfaces as a generic
  `BadRequestException('Login failed')` rather than echoing `error.message` — which was also a bare
  Prisma/JS error message reaching the client (the same class of leak #28 calls out).
- `NotAcceptableException` is gone from this file entirely; `NotFoundException` remains only in
  `getCurrentUser` (an authenticated route — no enumeration surface, a valid JWT is already required
  to reach it).

Test: `auth.service.spec.ts` — the two rejection cases now assert the exact
`UnauthorizedException('Invalid credentials')` rather than a bare `BadRequestException`; two new
cases assert `bcrypt.compare` actually runs against the dummy hash on an unknown email (timing
equalisation is only real if the compare executes, not merely returns a matching exception) and that
the dummy hash is built once and reused across repeated failed attempts, not re-hashed (~60ms) per
request; one more asserts an unexpected failure (e.g. a DB error) surfaces as `'Login failed'` and not
its own message. `changePassword`'s tests updated for `findOneWithPassword`. Typecheck clean, 32
suites, 291 tests pass.

| # | Issue | Where | Fix |
|---|---|---|---|
| 20 | ✅ **FIXED** — **`isActive` is never checked at login or refresh.** Deactivated users keep working; deactivation doesn't end sessions. | `auth.service` | `login` now throws `UnauthorizedException('Account is deactivated')` *after* the password match, so this can never be used to probe whether an email exists (#19) — reaching the check already requires knowing the password. `refreshAccessToken` fetches the user after `validateAndRotate`, and if inactive, calls `revokeAllForUser` (burning the token just rotated too) before throwing — a rotated token minted the instant before deactivation must not keep working. `UserService.update` detects the `isActive: true → false` edge inside its existing `$transaction` and revokes every non-revoked `RefreshToken` row for that user; reactivation and no-op updates on an already-inactive user do not fire it. Test: `auth.service.spec.ts` adds the deactivated-login case (asserting no token is minted) and the deactivated-mid-session refresh case (asserting `revokeAllForUser` is called and no access token is signed); `user.service.spec.ts` adds 4 cases on the transition edge. Typecheck clean, 33 suites, 300 tests pass. |
| 21 | ✅ **FIXED** — **Permission code collision = privilege escalation.** `permission.controller.ts` guards with `PR_R`/`PR_W` — the same codes `printer.controller.ts` uses. Anyone who can manage printers can mint permissions. | `rbac/permission/permission.controller.ts` | Renamed to `PN_R`/`PN_W` — `PM_R`/`PM_W` as the plan originally suggested was itself already taken, by the Payment module (`payments.service` reads `PM_R`/`PM_W`/`PM_RW` from the seed), so reusing it would have recreated exactly this bug one module over. Added the three `PN_*` rows to `prisma/seed.ts` under a new "Permission" module (the old `PR_*` rows stay, since `printer.controller.ts` still needs them). New `permission-codes.spec.ts` (new, 2 cases) walks every guarded controller's prototype via `Reflect.getMetadata(PERMISSIONS_KEY, ...)` and fails if the same code is ever declared on two different controllers — not just for this pair, any future collision trips it. Typecheck clean, 33 suites, 300 tests pass. |
| 22 | ✅ **FIXED** — **Password change / reset don't invalidate sessions.** No `revokeAllForUser`, so a stolen session survives a password change. | `auth.service` | `changePassword` and `resetPassword` both call `refreshTokenService.revokeAllForUser` (already used by #11's reuse-detection path) right after the new hash is written. The 15-minute access-token TTL is the accepted residual window, per the plan — this only needs to stop the session from being *renewable*. Test: `auth.service.spec.ts` asserts `revokeAllForUser` is called with the right user id on both success paths, and not called on either rejection path (wrong old password; invalid/expired reset token). Typecheck clean, 33 suites, 300 tests pass. |
| 23 | ✅ **FIXED** — **Reset token in the query string.** `POST /auth/reset-password?token=` — lands in access logs, proxies, Referer. | `auth.controller.ts:78` | `token` moved onto `PassresetDto` (`@IsNotEmpty`/`@IsString`) and the `@Query('token')` param removed from the controller — one `@Body() dto` now carries both fields, and the dead `Query` import came out too. Test: `auth.controller.spec.ts` asserts the controller forwards `dto.token`/`dto.password` with no query param involved. Typecheck clean, 33 suites, 300 tests pass. |
| 24 | ✅ **FIXED** — **`forgotPassword` has no throttle and no token cap** — unbounded rows per email. | `auth.service` | Throttle (5/min) was already in place from #13. `forgotPassword` now `deleteMany`s any outstanding `passwordResetToken` rows for the user before creating the new one, so repeated requests can never accumulate more than one live token per account. |
| 25 | ✅ **FIXED** — **Weak password policy.** `MinLength(8)` only, despite the comment claiming complexity rules. | `dto/passwordChangeDto.ts`, `passResetDto.ts`, `create-user.dto.ts` | All three password-setting fields (`newPassword`, reset `password`, create-user `password`) now carry `@MaxLength(72)` (bcrypt silently truncates past this — was a correctness gap, not just policy) and `@Matches` requiring lower+upper+digit+special via a shared regex. `prevPassword`/`prevPassword`-style compare fields are unchanged since they're checked against an existing hash, not set. No breach-list check added (out of scope for this pass). Typecheck clean, 33 suites, 300 tests pass. |
| 26 | ✅ **FIXED (lockout only)** — **No account lockout.** Unbounded password guessing per account. | `auth.service`, `user.service` | `User.failedLoginAttempts`/`lockedUntil` (migration `20260728050000_user_login_lockout`, additive). `recordFailedLogin` increments and locks for 15 min at 5 failures; `resetFailedLogins` clears both on a successful login. `login` checks `lockedUntil` **before** the bcrypt compare (so a locked account can't be used to keep grinding) but only after nothing has revealed whether the email exists (#19) — an unknown email has no row to lock and is never recorded against. Test: 8 new cases in `auth.service.spec.ts`/`user.service.spec.ts` (counter increments, locks at threshold, clears on success, locked account short-circuits before `bcrypt.compare`, expired lock allows login, unknown email records nothing). Typecheck clean, 33 suites, 308 tests pass. **2FA (`otplib`) still not done** — TOTP for privileged roles remains open. |
| 27 | ✅ **FIXED** — **Cookie domain is hardcoded to the wrong domain.** `domain: '.miskbd.com'` in prod, but the deployed host is `api.printobd.com`. | `auth.service.getCookieOptions` | Now reads `COOKIE_DOMAIN` (same pattern already used by `csrf.ts`/`guest-session.ts`), omitting `domain` entirely if unset. `env.validation.ts` fails boot when `NODE_ENV=production` and `COOKIE_DOMAIN` is empty, so a prod deploy can no longer silently ship the wrong domain. |
| 28 | ✅ **FIXED** — **No global exception filter.** Prisma/`Error` messages surface raw — column names, constraint names, connection strings in some cases. | new `AllExceptionsFilter` | `src/common/all-exceptions.filter.ts` (new), wired via `app.useGlobalFilters(...)` in `main.ts`. `HttpException`s pass through unchanged (already deliberate, safe shapes). Anything else — including `Prisma.PrismaClientKnownRequestError` — is mapped to an opaque `{ statusCode, message, requestId }` (P2002 → 409, P2025 → 404, everything else → 400/500); the real error and stack are logged server-side keyed by `requestId`, never sent to the client. Typecheck clean, 33 suites, 300 tests pass. |
| 29 | ✅ **FIXED** — **`:id` params are `+id`, never validated.** `+'abc'` → `NaN` → Prisma throws → 500 instead of 400. | every controller | Remaining offenders (`user`, `location/varsity`, `location/printing-point`, `printer`, `rbac/permission` controllers — `file-process`/`print`/`print-order` were already fixed under #1/#4/#7) switched to `@Param('id', ParseIntPipe) id: number`; a non-numeric id now 400s via Nest's built-in pipe instead of reaching Prisma as `NaN`. Typecheck clean, 33 suites, 300 tests pass. |
| 30 | ❌ **Not a bug — finding was wrong.** `UserRole.roleId` (`prisma/schema.prisma`) is `String`, because `Role`'s primary key is `name`, not an autoincrement id — `roleIds` names role *names*, not numeric ids. Confirmed by attempting the suggested `@IsInt({each:true})` fix: it fails `tsc` against `UserRoleCreateManyInput`. Left as `@IsString({each:true}) roleIds?: string[]`, matching the schema. | `dto/create-user.dto.ts` | No change needed. |
| 31 | ✅ **FIXED** — **`UpdateUserDto = PartialType(CreateUserDto)` exposed `isActive` and `password`** on `PATCH /user/:id` to any `US_W` holder, with no audit trail. | `dto/update-user.dto.ts` | `UpdateUserDto` now `OmitType`s `isActive`/`password` from `CreateUserDto` — the general PATCH can no longer touch either. Two new dedicated endpoints instead: `PATCH /user/:id/status` (`UpdateUserStatusDto`) and `PATCH /user/:id/password` (`AdminResetPasswordDto`, same complexity rule as #25), both still behind `US_W` and each logged via `Logger.warn` as a lightweight audit line. `UserService.updateStatus` carries the deactivation→session-revoke behaviour that used to live in `update` (#20); `adminResetPassword`/`setPasswordHash` replace the `update(id, { password } as any)` hack self-service change/reset used to lean on. A full audit-log table is not done here — the warn-level log line is the interim trail. Test: `user.service.spec.ts`'s deactivation cases moved to `updateStatus`; typecheck clean, 33 suites, 308 tests pass. |
| 32 | ✅ **FIXED** — **Redis was unauthenticated on a shared external network.** `docker-compose.yml` ran `redis:alpine` with no `requirepass`, on the shared `web` network, and `REDIS_PASSWORD` was optional. Any container on `web` could read/inject BullMQ jobs. | `docker-compose.yml`, `env.validation.ts` | Redis and the worker moved off `web` onto a new project-private `redis-internal` network (not `external:` — nothing outside this compose project can join it); `printo` keeps `web` too, for Traefik ingress. `redis`'s command now sets `--requirepass "${REDIS_PASSWORD:?...}"`, failing the container at start if unset. `env.validation.ts` makes `REDIS_PASSWORD` required when `NODE_ENV=production`, same fail-fast pattern as `COOKIE_DOMAIN` (#27). `.env.prod.example` updated with the requirement and a generation hint. |
| 33 | ✅ **FIXED** — **PII in logs.** Email addresses logged on every login attempt and on forgot-password. | `auth.service` | New `redactEmail()` helper (`ab***@domain.com`) applied to the four `logger.log`/`logger.warn` calls in `login` and `forgotPassword` that previously wrote the full address. Enough left to correlate a support ticket without persisting the full email to disk. Typecheck clean, 33 suites, 300 tests pass. |
| 34 | ✅ **FIXED** — **`BACKEND_PORT` is validated but never used** — `main.ts` hardcoded `app.listen(3005)`. | `main.ts` | `app.listen(process.env.BACKEND_PORT ?? 3005)`. |
| 35 | ✅ **FIXED** — **`console.log` in `PrismaService.onModuleInit`**; no graceful shutdown hooks, so in-flight requests are cut on deploy. | `prisma.service.ts`, `main.ts` | `prisma.service.ts` now uses a Nest `Logger` instead of `console.log`. `main.ts` calls `app.enableShutdownHooks()`, so `OnModuleDestroy`/shutdown signals now let Prisma and the in-process BullMQ payment-verification worker (#8) drain instead of being killed mid-request. Typecheck clean, 33 suites, 300 tests pass. |
| 36 | ✅ **FIXED** — **No API prefix/versioning** — `/user`, `/print`, `/health` at the root; no path to evolve breaking changes. | `main.ts` | `app.setGlobalPrefix('api', { exclude: ['health'] })`. `/health` stays unprefixed since `deploy.ps1` and container/LB health checks already poll it by convention (`HealthController` is `@Controller('health')`). **Client contract change:** every other route now lives under `/api/*` (e.g. `/user` → `/api/user`); `/health` and `/` are unaffected. |
| 37 | ✅ **FIXED** — **Worker-side DoS via crafted PDF.** 25 MB limit, but `totalPages` and ink-coverage rasterisation were unbounded work per file — a 25 MB PDF can hold tens of thousands of pages. | `lib/multer.ts`, `file-process/processor.ts`, `file-process.service.ts` | `processor.ts`: `MAX_PDF_PAGES` (`WORKER_MAX_PDF_PAGES`, default 500) is passed to Ghostscript as `-dLastPage=${MAX_PDF_PAGES + 1}`, so an oversized PDF is detected after rendering one page past the cap, not the whole document — the rejection is cheap by construction rather than a check run after the expensive part already happened. Both the `gs` and `libreoffice` child processes now carry a `timeout`/`killSignal: 'SIGKILL'` (`WORKER_JOB_TIMEOUT_MS`, default 120s) via Node's built-in `execFile` timeout, bounding a single job's worst case regardless of what made it slow (page count, pathological vector paths, a hung LibreOffice conversion). BullMQ's `attempts: 3` + exponential backoff and `concurrency: 2` were already in place (`file-process.module.ts`, `processor.ts`) and needed no change. `file-process.service.ts`: new per-owner upload quota (`UPLOAD_QUOTA_PER_DAY`, default 50) counts `FileProcess` rows created by the same owner in the trailing 24h and rejects with 429 at the cap — independent of the existing per-IP route throttle (#13), which a caller can evade by spreading requests across IPs but not by spreading them across time under one account/anonId. New vars registered in `OPTIONAL_NUMERIC` (`env.validation.ts`) and documented in both `.env.*.example` files. Typecheck clean; `file-process.service.spec.ts` and `env.validation.spec.ts` pass unchanged (no dedicated spec added for the quota/page-cap paths yet — they need a fake Ghostscript binary or a Prisma count mock beyond what the existing fixtures set up). |
| 38 | ✅ **FIXED (pipeline gate only)** — **Secrets hygiene / history.** `ec2/` (real host credentials, per commit `73fff1f`) was tracked before being untracked — the values are still in git history. | repo, `deploy.ps1` | `deploy.ps1`'s static gate now runs `gitleaks detect` when the binary is present, report-only (`-AllowFailure`, like the existing lint step) rather than a hard gate on day one, and warns rather than fails when gitleaks isn't installed. **Not done: rotating the `ec2/` credentials and rewriting git history — those are manual/operational, not a code change, and are still outstanding.** |

---

## Migrations

39. ✅ **FIXED** — **A committed migration was edited after being applied — `prisma migrate deploy`
    would refuse to run.** `prisma/migrations/20260714000000_aamarpay_default_gateway/migration.sql`
    was modified in the working tree (`"PaymentTransaction"` → `"payment_transaction"`). Prisma
    stores a checksum per migration row — including one that failed mid-apply — so an edited file
    fails with *"migration file has been modified"*. The trap in the pipeline: `deploy.ps1`
    **stage 4** migrates a throwaway DB *from empty*, so it passes there and only blows up at
    **stage 6** against Neon.

    Investigation: the table has been `payment_transaction` since `20260315185456_init` created it,
    so the committed statement targeting `"PaymentTransaction"` **can never have succeeded** — the
    gateway default was never actually set anywhere.

    Fix applied: reverted the file to its committed bytes (checksum integrity preserved), and added
    `20260728000000_fix_payment_transaction_gateway_default` carrying the correct statement. The
    one-time per-environment `prisma migrate resolve --applied 20260714000000_aamarpay_default_gateway`
    step is documented in a comment at the top of the new migration. `prisma validate` passes.

    Done first, out of order: it blocks every other fix that needs a schema change (#1, #5).

40. ✅ **FIXED** — **Schema-vs-migration drift is never checked.** The bug above exists because the
    original migration referenced `PaymentTransaction` while the model is `@@map("payment_transaction")`.
    `deploy.ps1` stage 2 now runs `prisma migrate diff --from-migrations ./prisma/migrations
    --to-schema-datamodel ./prisma/schema.prisma --exit-code` as a blocking step (needs no database),
    failing the build the moment `schema.prisma` and the applied migration history disagree. Documented
    in `prisma/MIGRATIONS.md#drift`.

41. ✅ **FIXED (going forward)** — **Six migrations named `init`.** History is unreadable; a rollback
    decision can't be made from the folder listing. The six early `..._init` folders are already
    applied and are left as-is — renaming an applied migration invalidates its checksum (#39).
    `deploy.ps1` stage 2 now diffs `prisma/migrations/*/migration.sql` against `origin/main` and fails
    if any migration folder *added on the current branch* still matches a generic
    `init`/`update`/`fix`/`migration` name (skipped with a warning if there's no `origin/main` to diff
    against, e.g. a fresh clone with no remote). Convention documented in `prisma/MIGRATIONS.md#naming`.

42. ✅ **FIXED** — **No rollback story for schema.** `deploy.ps1` rolls back the *image*, not the
    database, so a deploy that dropped or renamed a column leaves the previous image broken.
    `prisma/MIGRATIONS.md#expandcontract` now documents the rule next to the deploy script: additive-only
    migrations, both the new and previous release's code must tolerate the new shape, drop columns one
    release later, split enum-add-then-use across two migrations (as #5 already had to).

43. ✅ **FIXED** — **No seed/migration idempotency test.** `deploy.ps1` stage 4 now runs `prisma migrate
    deploy` and `prisma db seed` a second time back-to-back against the same throwaway database
    (immediately after the first `migrate deploy` that proves the history applies from empty), failing
    the build if either the second migrate or either seed run errors. Documented in
    `prisma/MIGRATIONS.md#idempotency`.

---

## Environment / config

44. ✅ **FIXED** — **`SMTP_*` was dropped from `REQUIRED`, but `forgot-password` still advertised
    success with mail disconnected.** `MailModule` is not wired up (`auth.module.ts`/`auth.service.ts`
    have it commented out), so `forgotPassword` minted a token, wrote it to the DB, and told the caller
    *"a password reset link has been sent"* — a link that could never arrive, since nothing sends it.
    That is worse than an outage: the caller has no signal that anything is wrong.
    **Fix applied.** `auth.service.ts` — a module-level `MAIL_ENABLED = false` flag (flip it back once
    `MailModule` is reconnected); `forgotPassword` now throws `ServiceUnavailableException` immediately,
    before any lookup or DB write, when mail is disabled. Throwing *before* `findByEmail` also means the
    503 path can't be used to enumerate accounts — it fires identically for a real or fake email.
    `resetPassword` needed no change: with no token ever minted, it already fails closed with its
    existing "invalid or expired token" error. Test: `auth.service.spec.ts`'s two `forgotPassword` cases
    now assert the 503 and that neither `findByEmail` nor `passwordResetToken.create` nor
    `sendPasswordResetEmail` run. Typecheck clean, 33 suites, 331 tests pass.
45. ✅ **FIXED** — **`REQUIRED` was flat across environments.** `COOKIE_DOMAIN`/`REDIS_PASSWORD` were
    already conditional on `NODE_ENV=production` (#27, #32). Added the rest: `env.validation.ts` now
    rejects `AAMARPAY_STORE_ID=aamarpaytest` (case-insensitive) and an `AAMARPAY_BASE_URL` pointing at
    `sandbox.aamarpay.com`, both only in production — a copy-pasted sandbox `.env` is otherwise a silent
    way to run prod against the test gateway (orders look paid, no money moves). Sandbox values stay
    valid in dev/test.
46. ✅ **FIXED** — **Semantic checks added to `validateEnv`.** `JWT_SECRET` length/default checks were
    already done under #12. Added: every comma-separated `CORS_ORIGINS` entry must parse as a URL (any
    environment) and must be `https` in production; `JWT_EXPIRATION_TIME` must match `/^\d+[smhd]$/`
    (rejects a bare number, decimals, or a typo'd unit); `DATABASE_URL` must contain `sslmode=require`
    in production. Test: `env.validation.spec.ts` adds a `production-only checks` block (sandbox
    store/base-URL rejection in prod but not elsewhere, non-https CORS rejected only in prod and only
    for the offending entry when multiple are listed, malformed CORS entries rejected in every
    environment, `sslmode=require` enforced only in prod) and a `JWT_EXPIRATION_TIME` block covering
    valid (`15m`/`1h`/`30s`/`7d`) and invalid (`15`, `15min`, `1.5h`, `m15`, empty) values.
47. ✅ **FIXED** — **`.env.dev.example` / `.env.prod.example` now asserted to cover exactly
    `REQUIRED ∪ OPTIONAL`.** `REQUIRED`/`OPTIONAL_NUMERIC` are exported from `env.validation.ts`, plus a
    new `OPTIONAL_OTHER` (`COOKIE_DOMAIN`, `REDIS_PASSWORD`, `SMTP_*`) for the optional, non-numeric
    keys that had no home before. `env.validation.spec.ts` reads both example files and diffs their key
    sets against the union, failing on either an unknown key or a missing one. This caught two real
    gaps: neither example file documented `BACKEND_PORT` (now added, defaulting to 3005 per #34), and
    `.env.dev.example` had `REDIS_PASSWORD` commented out and `COOKIE_DOMAIN` missing entirely (both
    added, empty, with a comment that they're prod-only).
48. ✅ **FIXED** — **`.env.test` asserted to contain nothing that looks like a real credential.**
    `env.validation.spec.ts` flags any `*SECRET*`/`*PASSWORD*`/`*PASS*`/`*SIGNATURE*`/`*KEY*` key whose
    value doesn't self-identify as fake (`test`/`invalid`/`fake`/`dummy`/`not used`), plus a check that
    `DATABASE_URL` still points at the `printobd:printobd` throwaway compose credentials — so a future
    edit can't quietly swap in something real. All current values in `.env.test` already pass.

Test: all four env-file checks live in `src/config/env.validation.spec.ts`. Typecheck clean, 33 suites,
331 tests pass.

---

## Test plan

Current state: **24 of 26 `.spec.ts` files are 21–23-line "should be defined" scaffolds.** Only
`auth.service.spec.ts` (385 lines) and `auth.guard.spec.ts` carry real assertions. E2E is 3 smoke
tests against a running container. Effective coverage on money and access-control paths: zero.

Write tests in this order — each tier is chosen so a regression of the corresponding P0/P1 above
fails a test.

### Tier 1 — access control (integration, in-process Nest app + test DB)
`test/access-control.e2e-spec.ts`
- A table-driven matrix over **every route**: for each, assert the response for (a) no cookie,
  (b) valid cookie without the permission, (c) valid cookie with it. Any route not in the table
  fails the test — this is what stops a new controller from shipping unguarded (#1, #4, #7).
- Permission codes are unique across controllers (#21).
- `US_R` responses never contain a `password` key — deep-scan the JSON (#18).
- IDOR: user A cannot read/patch/delete user B's `file-process`, `print`, `print-order`; anon
  session A cannot read anon B's orders by `anonId` (#1, #7).
- `PATCH /user/:id` cannot escalate roles or flip `isActive` without `US_W`; body properties not in
  the DTO are rejected, not silently accepted (#17, #31).

### Tier 2 — auth & session (unit + integration)
`src/auth/*.spec.ts` (extend the existing suite)
- Login: wrong password, unknown email, and inactive user all return the **same** status and body
  (#19, #20).
- Logout with a forged `refresh_token=<otherUsersId>.junk` does **not** revoke that token (#11).
- Refresh: expired, revoked, malformed (`no dot`, `abc.x`, `1.`, empty), reused → correct 401 and
  reuse revokes the family; two concurrent refreshes with the same cookie (rotation race).
- Cookie flags asserted per `NODE_ENV`: `httpOnly`, `secure`, `sameSite`, `domain` from env (#27).
- `AuthGuard`: no cookie, malformed JWT, `alg: none`, token signed with a different secret,
  expired token, `@Public()` override, and `@Public()` + garbage token.
- Password change/reset revokes all refresh tokens (#22); reset token is single-use, expires at
  15 min (test the boundary with fake timers), and a wrong-hash token is rejected.
- `RequirePermissionGuard`: `X_RW` satisfies `X_R`/`X_W`; `X_R` does **not** satisfy `X_W`; empty
  permissions array; `user` absent; a permission with multiple underscores (`A_B_R`) — current
  `split('_')` mishandles this.

### Tier 3 — payments (unit, gateway mocked)
`src/payments/payments.service.spec.ts`
- `searchTransaction` throws / times out / returns `{}` → transaction stays `PENDING` and is **not**
  marked `SUCCESS` from the callback body (#8). This is the single most important test in the repo.
- Forged IPN with correct `tran_id`, correct amount, `pay_status=successful`, verification
  unavailable → rejected.
- `tran_id` mismatch → `INVALID`. Amount short by 2 BDT → `INVALID`. Amount short by 0.5 → accepted
  (documents the ±1.0 tolerance deliberately).
- Replay: second successful callback for the same `tran_id` is a no-op; `POST /payments/fail` after
  `SUCCESS` cannot downgrade it (#9).
- Unknown `tran_id`; missing `tran_id`; `pay_status` casing variants; `status_code === '2'`;
  `cancelled`/`canceled` spellings.
- `createPaymentSession`: amount recomputed from the order and a mismatched client amount rejected
  (#6); order with zero prints; gateway init failure marks `FAILED` and rethrows.
- Callback body containing `printOrderId`/`status`/`amount` keys cannot influence stored columns.

### Tier 4 — pricing (pure unit — highest value per line)
`src/lib/cost.spec.ts` — `calculateCostWithCoverages` is pure and priced in real money:
- 1 page / 1 copy baseline; `SINGLE` vs `DOUBLE_SIDED` odd page counts (the classic off-by-one);
  `pagesPerSlide` 1/2/4/6 with non-divisible page counts; `B_W` vs `COLOR`.
- `pageRange` parsing: `"1-3"`, `"1,3,5"`, `"3-1"` (inverted), `"0-5"`, `"1-999"` beyond
  `totalPages`, `""`, `"abc"`, `"1-"`, `"--"`, ranges that overlap. Each must be a 400, never a
  silent 0 or `NaN` price.
- `coverages` array shorter/longer than `totalPages`, empty, containing `null`/negative/>100.
- Property test: cost is monotonic in copies and pages, always finite, always ≥ `PLATFORM_FEE`.
- `PLATFORM_FEE` applied exactly once per order, not per print.

### Tier 5 — orders & uploads
`src/printing/print-order/print-order.service.spec.ts`
- New order is **not** `RECEIVED` (#5); only payment finalisation promotes it.
- `userId`/`anonId` come from the session, not the body (#7).
- `fileProcessId` referencing another user's file → rejected; file not `DONE` → 400; duplicate ids in
  one order; empty `prints[]`; unknown `printerId`; inactive printer.
- Payment-session failure after order creation leaves a consistent state (currently the order
  survives without a payment — assert the intended behaviour explicitly).
- `updateStatuses`: a printer cannot move another printer's orders; invalid transitions
  (`DELIVERED → RECEIVED`); bulk array with one bad id is all-or-nothing.

`src/printing/file-process/file-process.service.spec.ts`
- `file` undefined → 400 not 500 (#3); `originalname` = `../../etc/passwd`, `a\nb`, 300 chars,
  `x.pdf.exe`, `X.PDF` (uppercase — the current regex is case-sensitive and rejects it);
  wrong magic bytes with a `.pdf` name.
- Over-5 MB rejected; R2 upload failure doesn't leave a row in `PROCESSING`; enqueue failure marks
  `FAILED` (already implemented — lock it in).

### Tier 6 — config & migrations
`src/config/env.validation.spec.ts`
- Each `REQUIRED` key missing individually → throws naming that key; empty string and whitespace-only
  are rejected; non-numeric `REDIS_PORT`; malformed URLs; bad `NODE_ENV`; every new semantic rule
  from #46; `.env.*.example` key sets match `REQUIRED ∪ OPTIONAL` (#47).

Pipeline steps (add to `deploy.ps1` stage 2/4)
- `prisma migrate diff --exit-code` — fails on schema drift (#40).
- `migrate deploy` twice + `db seed` on a fresh DB — idempotency (#43).
- `npm audit --audit-level=high` and a gitleaks scan (#38).
- Coverage thresholds, ratcheted: start by requiring 90% on `src/lib/cost.ts`, `src/payments/**`,
  `src/auth/**` and leave the global bar low, then raise it.

### Tier 7 — extend the container smoke test
`test/smoke.e2e-spec.ts` currently checks `/`, `/health`, 404. Add:
- `helmet` headers present; Swagger **not** served when `NODE_ENV=production`.
- An unauthenticated call to one route from each module returns 401/403, not 200 — a cheap
  production-config canary for #1/#4/#7.
- Throttler returns 429 after N rapid logins (#13).
- A CORS preflight from a disallowed origin is rejected even outside production (#16).
- An error response body contains no stack trace and no `prisma` string (#28).

---

## Suggested sequencing

1. **Stop the bleeding (days):** #1–#12 — guards on `file-process`/`print`/`print-order`, fail-closed
   payment verification, server-side pricing, `AWAITING_PAYMENT`, logout fix, delete the secret
   fallbacks. Land Tier 1 + Tier 3 tests alongside so they can't regress.
2. **Baseline controls (1 week):** throttler, helmet, CSRF, CORS allowlist, `whitelist` validation,
   global exception filter, `ParseIntPipe`, password-hash leak, cookie domain, Redis auth.
   Tier 2 + Tier 4 tests.
3. **Migration safety (parallel, do before the next prod deploy):** #39 first — that one is blocking.
   Then drift check, expand/contract policy, idempotency step.
4. **Depth (2–3 weeks):** presigned R2 URLs, worker DoS limits, audit logging, 2FA for admin roles,
   session-on-deactivate, secret rotation, Tier 5–7 tests and coverage ratchet.

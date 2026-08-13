# Printable PDF conversion

How Office documents and images became printable, why the print client used to
wedge, and what still has to change outside this repo.

Touches `printobd-nestjs` and `print-client`. Written against the change that
adds `FileProcess.printableKey` (migration `20260814000000_file_process_printable_pdf`).

---

## The problem

Uploads accepted 18 extensions and customers were quoted and charged for all of
them, but only PDFs actually printed. Three separate faults, discovered in that
order and each masking the next.

### 1. One unprintable file stopped the entire shop

The severe one, and not a format bug.

`waitForJob` in `client/worker.go` polls CUPS until a job reaches a terminal
state. Its `default:` branch — pending, held, processing, **stopped** — did
nothing but re-check the printer's attention reason. It had **no wall-clock
bound at all**. The only bounded paths were "CUPS is answering unreadably"
(`UnverifiedLimit`) and "CUPS has forgotten this job" (`vanishGrace`).

That matters because of what CUPS does when a filter fails. The default
`ErrorPolicy` is `stop-printer`: the queue is **disabled** and the job stays
pending. Nothing errors, nothing prints, and the client polls that job forever.
`ActiveOrder()` keeps returning it, so no later order is ever claimed either.

Observed symptom: no paper, and the client stuck — not just for that order, for
every order behind it.

Making it harder to diagnose, `attentionFromReasons` mapped the `paused`
printer-state-reason to `PRINTER_OFFLINE`, which reads as a cable fault. The
actual fix on a wedged device is `cupsenable`.

### 2. Office documents were never converted

`getDownloadUrl` signed `fileKey` — the original `.docx`. The client ran
`lp report.docx` on a device whose CUPS has no filter for OOXML.

The conversion already existed. `processor.ts` ran
`libreoffice --headless --convert-to pdf` to count pages and measure ink, then
deleted the PDF in a `finally`. The one artefact that would have solved this was
produced on every Office upload and thrown away.

### 3. JPEGs printed as blank sheets

PNG printed correctly, which ruled out "the device has no image filter" — the
filter chain is present and works. The remaining difference is the CUPS filter's
own JPEG reader, which is exactly what handles progressive and CMYK JPEGs worst,
and both are what phones and the web produce constantly.

This one is inferred rather than confirmed on-device. The `lp` stderr is logged
at Warn in `worker.go` if you want certainty. The fix holds either way, because
the JPEG stops being decoded by CUPS at all.

---

## What changed

### Backend — convert once, server-side, and keep it

`FileProcess` gains one nullable column:

```prisma
printableKey String?
```

It means **the key to serve**, not "the key of a converted file":

| upload | `fileKey` | `printableKey` |
|---|---|---|
| `.pdf` | `uploads/{uuid}.pdf` | **the same key** — no duplicate object |
| `.docx` | `uploads/{uuid}.docx` | `prints/{uuid}.pdf` |
| `.jpg` | `uploads/{uuid}.jpg` | `prints/{uuid}.pdf` |

`NULL` means no printable exists — a row from before this column, or one that
never reached `DONE`. There is deliberately no backfill.

**Worker** (`src/printing/file-process/processor.ts`) now produces a PDF for
every kind *before* measuring anything, so one measurement path runs over all of
them:

- Office → `officeToPdf` (unchanged LibreOffice call, but into a per-job
  `mkdtemp` and now asserting the output exists — LibreOffice exits 0 having
  produced nothing on some malformed inputs).
- Image → `imageToPdf` → `imageToA4Pdf` (new, `image-to-pdf.ts`).
- PDF → itself.

The result is uploaded to `prints/{jobId}.pdf` **inside the try, strictly before
the `DONE` update**. `DONE` is what lets a file be added to an order, so a `DONE`
row with nothing printable behind it would be the original bug relocated.

Because the key is derived from the row's UUID, the job is idempotent, which is
what makes the newly added `attempts: 3` retry safe.

**Image → A4 PDF** (`src/printing/file-process/image-to-pdf.ts`) — pure
`Buffer → Buffer`, sharp + pdf-lib, no native deps and **no Dockerfile change**:

- `.rotate()` with no argument applies EXIF orientation. Mandatory — `embedJpg`
  ignores EXIF, so without it every portrait phone photo prints sideways.
- Transparency flattened to white; colourspace forced to sRGB (CMYK JPEGs
  otherwise embed inverted).
- The **page** rotates to match the image, never the image to match the page.
- Contain-fit, centred, inside a 36pt margin — outside the ~4–5mm hardware
  non-printable edge, so nothing priced gets clipped.
- Embedded raster capped at 300 effective DPI, so a 25 MB TIFF doesn't become a
  40 MB PDF fetched inside a 5-minute presigned URL.

**`getDownloadUrl`** now resolves in this order:

1. `printableKey` → presign it, with `Content-Type: application/pdf` and a
   `Content-Disposition` filename rewritten to `.pdf`.
2. no `printableKey`, `.pdf` `fileKey` → presign it (legacy PDFs still work).
3. anything else → **409 `UNPRINTABLE_LEGACY_FILE`**.

409 rather than 404 because the request is well-formed and authorised — it is
the row's state that cannot satisfy it — and because 404 is already the
"not yours" mask, which support needs to keep distinguishable. Authorisation
still runs first, so an unprintable row never becomes an existence oracle.

**Also:** `remove()` deletes both objects (deduplicated, since a PDF upload has
one object referenced twice); `putR2Object` in `r2.client.ts` is now the single
upload primitive shared by the API and the injector-less worker;
`uploadKindForExtension` replaces the worker's duplicated extension lists.

**`.bmp` was dropped from the allowlist.** sharp has no BMP decoder, so every
BMP upload has *always* been admitted and then failed ~30s later with nothing
the customer could act on. Rejecting it at upload is the same outcome told
honestly. Re-adding it means adding a decoder, not just the table entry.

### Print client — stop one bad job from stopping the shop

- **`StallLimit`** (`PRINTO_STALL_LIMIT`, default 15m) bounds the non-terminal
  wait. Measured from the **last observed progress**, not from submission, so a
  500-page job that is steadily printing is never cut off.
- **`giveUpStalled`** cancels the CUPS job (an abandoned job keeps its place at
  the head of a disabled queue, so the stall would otherwise just move), fails
  the chunk, and lets `finish()` close the order. It never reprints.
- **`PRINTER_STOPPED`** is now distinguished from `PRINTER_OFFLINE`, via IPP
  `printer-state` and `printer-is-accepting-jobs`, so a disabled queue says so.
- **`finish()`** propagates the real reason instead of hardcoding
  `PRINT_FAILED`.
- **`checkDownloadedFile` enforces `%PDF-` unconditionally.** It previously only
  checked when the *name* ended `.pdf`, reasoning that it must not reject a type
  the backend legitimately sends. That reasoning is now inverted: the backend
  always sends PDF, so a non-PDF body means the conversion did not happen.
- Cache files are named `.pdf`; `lp` format refusals are classified permanent
  and skip the retry budget.

---

## What you need to change outside these two repos

### Frontend (`printobd-frontend`) — required

**1. The print page only accepts PDFs today.** This is the change that actually
turns the feature on for customers.

`app/print/print-client.tsx:70`:

```ts
const accept = useMemo(() => ["application/pdf", ".pdf"].join(","), []);
```

Widen it to the server's allowlist. Keep the two in step — the server is
authoritative and will 400 anything else.

**2. `image/*` is now wider than the server accepts.**
`lib/products/catalog.ts` — `DOC_ACCEPT` uses `image/*`, which includes
`image/bmp`. BMP is now rejected at upload. Replace the wildcard with the
explicit list so the file picker cannot offer a file the server will refuse:

```
.pdf,.jpg,.jpeg,.png,.gif,.tif,.tiff,.webp,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.odt,.ods,.odp
```

The same applies to the two `"image/*,application/pdf"` entries in that file.

**3. Handle 409 `UNPRINTABLE_LEGACY_FILE`** wherever you wire a download or
reprint button. Nothing in the frontend calls `download-url` today, so there is
no live breakage — but when you add one, a 409 means "this upload predates
conversion, ask the customer to upload it again", not a generic error.

**4. Downloads now return a PDF**, whatever was uploaded. The
`Content-Disposition` filename is rewritten to `.pdf` server-side, so a normal
anchor download is already correct. Only worth noting if any UI promises the
customer their original file back.

**5. No change needed to `stripStorageRefs`** (`lib/file-process/api.ts`) — it
rebuilds the row field by field rather than spreading, so `printableKey` cannot
leak through the admin listing by default. That property is why it was written
that way; keep it that way and do not add the field.

### Devices — required

1. **Deploy the new client binary.** The stall bound is the fix for the wedge;
   until it ships, one unprintable document still stops a machine.
2. **Re-enable any queue that is currently disabled** — `cupsenable <printer>`.
   Existing wedges do not clear themselves, and a device stuck today will stay
   stuck after the deploy.
3. **Optional:** `PRINTO_STALL_LIMIT` (default `15m`). Setting it to `0`
   restores the old unbounded behaviour, i.e. the wedge — don't.

### Deploy order

Backend first, then devices. The new client refuses any non-PDF body, so if it
reaches a device before the backend is converting, Office and image orders fail
fast with a named reason instead of printing. Backend-first means the printable
exists before anything asks for it.

The migration is additive and nullable, so the currently-deployed backend keeps
running unchanged against the new schema — it simply never reads the column.
Rollback is safe and just serves originals again.

---

## Consequences to be aware of

- **Image pricing changes.** Ink coverage for an image used to be measured
  against the image's own pixel area, so a small photo was priced as though it
  covered the whole sheet. It is now measured on the A4 page it will actually be
  printed on. Quotes for image uploads will generally **drop**. This is a
  correction, not a regression — but tell whoever owns pricing before it ships.
- **Storage roughly doubles** for Office and image uploads: the original plus
  the printable. The separate `prints/` prefix exists so an R2 lifecycle rule
  can expire `uploads/` later without touching code.
- **Legacy non-PDF rows will 409.** There is no backfill by choice. If a queue
  of unprinted legacy Office or image orders exists, those customers must
  re-upload. Legacy `.pdf` rows are unaffected.
- **`processor-inkcov.ts` still carries its own extension list including
  `.bmp`.** It is dead code, documented as kept for reference in
  `src/printing/README.md` — but it is now inconsistent with the live path.

---

## Verification

Backend: `npm run prisma:generate && npx tsc --noEmit && npx jest`
— 1606 tests / 57 suites pass. `npx prisma validate` clean.

Print client: `go build ./... && go vet ./... && go test ./...` — all clean.

End-to-end, worth doing before release:

1. Upload one of each: `.pdf`, `.docx`, `.xlsx`, `.pptx`, a rotated phone
   `.jpg` (EXIF orientation 6), a **progressive** `.jpg`, a **CMYK** `.jpg`,
   `.png` with alpha, `.webp`, `.tif`, animated `.gif`. Each must reach `DONE`
   with `printableKey` set. `.bmp` must 400 at upload.
2. `curl` each `download-url`; `head -c 5` must be `%PDF-` every time. Open the
   image-derived PDFs: A4, centred, right way up, **not blank**.
3. Set `printableKey = NULL` on a `.docx` row → expect 409
   `UNPRINTABLE_LEGACY_FILE` and no presign attempt.
4. **The wedge test.** Point a device at a NULL-`printableKey` row. Expect one
   loud failure with a named reason, and the **next order starting within one
   poll cycle**. This is the one that matters most — it is the regression that
   took a whole machine offline.

> Note: `npm run lint:ci` fails repo-wide with ~26k `Delete ␍` errors from
> Windows line endings — pre-existing and unrelated (an untouched file has 388
> of them). Formatting in the changed files was fixed by hand rather than with
> `--fix`, which would have rewritten line endings across each file.

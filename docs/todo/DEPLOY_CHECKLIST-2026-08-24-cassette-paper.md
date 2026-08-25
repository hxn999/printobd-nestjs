# Deploy checklist — per-cassette plain paper (2026-08-24)

Feature: plain paper counted separately for cassette 1 and cassette 2, with the
print client routed to cassette 1 until it drops below its switch point and to
cassette 2 after that.

Wire contract:
[`docs/modules/printer/api-contract/README.md`](../modules/printer/api-contract/README.md).

## The one design decision worth reading

Plain paper now leaves stock **per chunk, as it prints**, not once per order at
`PRINTED`.

That is not an optimisation. The client asks which cassette to use before each
chunk; if stock only moved at `PRINTED`, that answer could not change while an
order was still running, so an order could never switch cassettes mid-way and
the feature would collapse into "pick one tray at the start".

`paperDeductedAt` survives unchanged as the exactly-once guard, but now settles
only `max(plainSheetsRequired − plainSheetsConsumed, 0)` — zero whenever the
client reported everything it printed.

## What ships

**`printobd-nestjs`**

| File | Change |
|---|---|
| `prisma/schema.prisma` | `Printer`: `storedPlainPagesC1`, `storedPlainPagesC2`, `minPlainPageThresholdC1`, `plainCassetteCapacity`. `PrintOrder`: `plainSheetsConsumed`. New model `PrinterPaperConsumption`. |
| `prisma/migrations/20260824120000_split_plain_paper_by_cassette/` | Additive: 5 columns, 1 table, guarded backfill. |
| `src/printer/printer.service.ts` | New `nextPaperTray`, `consumePaper`. `addPaper` takes a cassette. |
| `src/printer/printer.controller.ts` | New `GET paper/next-tray`, `POST paper/consume` — `AuthGuard` only, **no** `@RequirePermissions`. |
| `src/printer/printer.module.ts` | Imports `DevicesModule` for `DeviceIdentityService`. |
| `src/printer/dto/` | New `next-paper-tray.dto.ts`, `consume-paper.dto.ts`; `add-printer-paper.dto.ts` gains optional `cassette`. |
| `src/printing/print-order/print-order.service.ts` | `assertPaperAvailable` reads C1+C2 and nets off `plainSheetsConsumed`; `updateStatuses` settles the remainder. |
| `src/access-control.spec.ts` | Two new routes classified as `auth`. |
| specs | `printer.service.spec.ts` (+11), `print-order.service.spec.ts` (+7, incl. the old-client compatibility block). |
| docs | This file; `docs/modules/printer/api-contract/README.md`. |

**`printobd-print-client`** (ships on its own schedule — see Ordering below)

| File | Change |
|---|---|
| `client/cups.go` | `trayVocab` reads `lpoptions -l` and resolves tray names against what the queue advertises. `paperSource` splits banner vs content. |
| `client/worker.go` | `resolveTray` per chunk; `reportPaper` at completion; `sweepUnreportedPaper` retry. New `errTrayUnknown`. |
| `client/api.go` | `NextTray`, `ReportPaper`. |
| `client/store.go` | `chunks.tray`, `chunks.paper_reported` + queries. |
| `client/main.go` | `PRINTO_TRAY_CASSETTE_1` / `_2`. |

## Pre-deploy

- [x] `npx tsc --noEmit` — clean.
- [x] `npx jest` — 60 suites, 1800 tests, green.
- [x] `npx prisma validate` — schema valid.
- [ ] `prisma migrate deploy` twice against a throwaway DB; second run is a
      no-op (deploy.ps1 stage 4).
- [ ] `prisma migrate diff --from-migrations --to-schema-datamodel --exit-code`
      — no drift (deploy.ps1 stage 2).

## Post-deploy — required, or nothing prints from cassette 2

**The backfill puts every printer's existing plain stock in cassette 1 and
leaves cassette 2 at `0`.** That is deliberate: nobody has counted the second
cassette, and inventing a number would be worse than starting from a known one.

Until cassette 2 is entered, a printer whose cassette 1 falls below its switch
point will be routed to a cassette the backend believes is empty. It will still
print — nothing here refuses work, and the printer's own `media-empty-error` is
the real backstop — but the counts will go negative, which is the designed
signal that paper arrived from somewhere the backend did not know about.

For each printer:

```
POST /api/printer/:id/paper   { "addPages": <sheets>, "cassette": 2 }
```

Then sanity-check the switch point (`minPlainPageThresholdC1`, default 30) and
`plainCassetteCapacity` (default 500) against the actual trays.

## Backward compatibility

**Old print client → new backend.** Fully supported, and pinned by
`print-order.service.spec.ts` → `paper deduction (old print client)`.

| Surface | Guarantee |
|---|---|
| `POST /print-order/update-status` | Request shape unchanged. `BulkUpdateOrderStatusDto` gained no fields; `{id, status}` is still the whole contract. |
| Deduction | An old client never reports chunks, so `plainSheetsConsumed` stays `0`, the remainder equals the full order, and cassette 1 is charged exactly what the flat pool used to be. |
| Idempotency | `paperDeductedAt` is untouched, so a re-sent `PRINTED` still deducts nothing. |
| `POST /printer/:id/paper` | `cassette` is optional and defaults to `1`. Existing callers are unaffected. |
| Everything else | `my-printer-orders`, `:id/progress`, `download-url`, `devices/logs` unchanged. |

One behaviour difference worth stating: an old client's orders always draw from
cassette 1, because it cannot say which tray it used. If the shop physically
loaded cassette 2, C1 goes negative — the designed signal that paper came from
somewhere the backend did not know about.

> **Bug found and fixed during this audit.** The first cut decremented the
> legacy `storedPlainPages` per chunk in `consumePaper` *and* again by the full
> order in `updateStatuses`, roughly halving a shop's apparent stock in that
> column. That column exists solely so a rolled-back image reads an accurate
> number, so the doubling would have made the previous release refuse orders
> the machine could print. It now takes the same remainder as cassette 1, so
> `consumed + remainder == plainSheetsRequired` — exactly what the old code
> deducted in one go. Pinned by "keeps the legacy pool equal to the sheets the
> order really took".

**New print client → old backend.** Also handled, because clients and the
backend deploy on separate schedules and a fleet can update first. `404`/`405`
on either new route is read as "this backend has no per-cassette routing"
rather than "the server is down": the client latches that, prints from the
queue's default tray, and settles unreported chunks instead of parking every
order until the server catches up. Pinned by `TestOldBackendDoesNotParkTheShop`
and `TestOldBackendDoesNotStrandUnreportedChunks`.

Note the asymmetry is deliberate: a `500` still parks the order
(`PAPER_TRAY_UNKNOWN`), because that is a transient fault worth waiting out.

## Ordering

Backend first, client second. The client is the only caller of the two new
routes, and an older client simply never calls them — it keeps printing from
the queue's default tray, and `updateStatuses` deducts the full order because
`plainSheetsConsumed` stays `0`. That is exactly the pre-feature behaviour, so
there is no window where the two releases disagree.

Rolling the backend image back is safe: `storedPlainPages` is still written by
refills and by both deduction paths, so the previous release finds a stock
number it recognises.

## Verify on one machine before the fleet

CUPS discards an option name it does not recognise **silently** — no error, no
warning, nothing in the job. This is the one thing no test can prove:

```
lp -d <queue> -o InputSlot=Tray2 -o media=A4 <file>
tail -2 /var/log/cups/page_log
```

Physically confirm the sheet came from cassette 2. Repeat for `Tray1` and
`Rear`. Then check the client logged its resolved mapping at startup:

```
INFO  cups  paper sources on "Canon_GX7000": InputSlot=Auto,Rear,Tray1,Tray2
```

Then, end to end: set `storedPlainPagesC1` a few sheets above
`minPlainPageThresholdC1`, place a multi-chunk order, and confirm the client
switches to `cassette-2` mid-order at a chunk boundary, both counts fall as
chunks finish, and the remainder at `PRINTED` is zero.

## Known and accepted

- **A backend outage now pauses printing.** `resolveTray` parks the order as
  `PAPER_TRAY_UNKNOWN` rather than guessing a tray, because the counts exist
  only on the server and a guess would put them out of step with the paper
  physically in the machine — a drift nothing downstream can detect. Nothing is
  failed and no paper is spent; every cycle retries. This is a real behaviour
  change for an unattended machine and was chosen deliberately.
- **The placement race is unchanged** (`print-order.service.ts:464-470`): two
  orders placed in the same instant can still both pass against the same last
  sheets.
- **Unreported chunks overstate stock until settled.** A client that prints and
  dies before reporting leaves the gap for the `paperDeductedAt` claim to
  settle at `PRINTED`; one that never reaches `PRINTED` leaves it overstated
  indefinitely. Worth a reconciliation report for operators later.

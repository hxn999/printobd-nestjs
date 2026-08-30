# Deploy checklist — short prints after per-cassette routing (2026-08-30)

Incident fix. Customers on device `printo` received the first two pages of a
multi-page order while everything in the stack reported the whole thing
delivered. Reported orders: **447, 475, 476**.

Follows [`DEPLOY_CHECKLIST-2026-08-24-cassette-paper.md`](./DEPLOY_CHECKLIST-2026-08-24-cassette-paper.md),
which is the change that introduced the behaviour.

## What went wrong

Per-cassette routing made content pages name a tray for the first time. Before
it, no page ever selected a paper source — content never set one, and the
banner's `media-source=rear` was discarded unrecognised by a queue built from a
generated `ippeve.ppd`, which takes `InputSlot`. Every sheet came from the queue
default and the printer was free to feed from whichever tray had paper.

Pinned to `InputSlot=Tray1`, it no longer is. A cassette that runs dry now stops
the job part-way — and three things conspired to make that silent:

1. **`attentionFromReasons` ignored the report.** It stripped `-warning` and
   `-report` and treated the result as advisory, for every condition. A printer
   told which tray to use reports the source it cannot feed from as a *warning*
   — it still has other trays, it simply has not been allowed to use them — so
   `media-empty-warning` returned "no attention" and the client waited on
   nothing.
2. **CUPS still called the job complete.** `job-media-sheets-completed` is
   filled from the filter pipeline, not from printer feedback: on this Canon a
   7-page job read `7/7` two seconds after `lp` returned and then printed for
   another forty. `/var/log/cups/page_log` is written from the same accounting,
   so it corroborates nothing.
3. **`nextPaperTray` would route to a cassette that does not exist.** Once
   cassette 1 crossed its switch point the client was sent to cassette 2
   unconditionally — including on single-cassette hardware, where
   `storedPlainPagesC2` is permanently 0. Not implicated in 447/475/476 (all 42
   logged chunks say `cassette-1`) but armed.

The order then closed `✓ complete → ✓ marked PRINTED on server`, and the CUPS
sheet count was reported to `POST /api/printer/paper/consume`, debiting the
cassette for paper that never moved.

## What ships

**`print-client`**

| File | Change |
|---|---|
| `client/cups.go` | `attentionFromReasons`: paper and jam conditions block at every severity; new `splitReason` separates a reason from its suffix so the advisory rule stays per-condition. Adds `input-tray-missing`. |
| `client/cups.go` | `jobFromAttrs`: falls back to `job-impressions-completed` only when `job-media-sheets-completed` is **absent**, not when it is zero. New `attrIntOK`; `CupsJob.SheetsAreImpressions` records which answered. |
| `client/worker.go` | `waitForJob`: a job reaching `jobCompleted` while the printer reports paper or a jam is not counted as printed — new `failUndelivered`, `blocksDelivery`. |
| tests | `cups_test.go` (+9 severity cases), `worker_test.go` (+3 delivery cases), `ipp_fake_test.go` (`printerReplyReasons`). |

**`printobd-nestjs`**

| File | Change |
|---|---|
| `src/printer/printer.service.ts` | `nextPaperTray` only names cassette 2 when it actually holds paper. |
| `src/printer/printer.service.spec.ts` | The `(0, 0)` case now expects `cassette-1`; new case for `(30, 0)`. |

No schema change. No migration. Backend and client are independently
deployable — the client fix stands alone, and the backend fix only narrows an
answer the client already handles.

## Order of operations

Deploy the **backend first**, then release the client. Neither depends on the
other, but the backend change removes a way to reach the bad state while the
fleet is still updating.

## Backend deploy

1. Merge to `main`; CI runs `jest` (1801 tests) and `tsc --noEmit`.
2. **Actions → Deploy → prod.** Waits on reviewer approval, per
   [`docs/parameter-store.md`](../parameter-store.md).
3. Health: `GET https://<API_HOST>/health` green. `roll.sh` restores
   `.env.prod.bak` and fails the run on its own if not.
4. Smoke, against a printer with `storedPlainPagesC2 = 0`:
   ```
   GET /api/printer/paper/next-tray?device_id=<id>
   ```
   must answer `cassette-1` whatever `storedPlainPagesC1` is.

## Client release

1. Tag and let CI build + sign both architectures.
2. **Stage the rollout.** `FleetControl` — put `printo` in the first bucket
   alone and hold the rest. This device is the only one with a reproduction.
3. Watch `journalctl -u printo-updater` for the new startup line naming the
   queue's paper sources, then place a multi-page order and confirm it completes
   clean.
4. Widen the rollout only after one full order prints end to end.

## Verification on the machine

The check that confirms the diagnosis, and the one thing this session could not
do remotely:

1. **Count the sheets physically in cassette 1 and compare with
   `Printer.storedPlainPagesC1`.** A gap is the root cause — the tracked count
   is bookkeeping kept in step by hand through `addPaper`, and nothing today can
   see it drift.
2. Run cassette 1 down to ~2 sheets deliberately and place a 10-page order. It
   must now park with `OUT_OF_PAPER` rather than closing PRINTED with 2 sheets
   in the tray.
3. Confirm `POST /api/printer/paper/consume` is **not** called for that chunk.

## Config change on `printo`

`PRINTO_TRAY_CASSETTE_2` defaults to `Tray2`. The queue advertises it
(`InputSlot: Auto Rear *Tray1 Tray2`) but a GX7000 has one cassette. Unset it in
`/opt/printo/.env` so `cassetteTray` yields `""` and the queue default stands.
The backend fix above makes this belt-and-braces rather than load-bearing.

## Repair

Orders **447, 475, 476** were paid, marked PRINTED and under-delivered. They
need reprints, not refunds. The counters cannot identify others with the same
signature — confirm with customers.

## Still open, not in this change

- **Order 415** has retried `PRINTED` every 10s since Aug 28 against
  `HTTP 404 "Some orders not found"` — ~3,000 calls/day, still running. It did
  not survive the 2026-08-28 Neon migration. On Aug 29 the backend answered a
  token refresh with `429 ThrottlerException`. Needs a give-up path for a 404
  that cannot resolve.
- **Orders 210 / 272 / 273 are stranded** — the backend returns them `RECEIVED`
  every poll and the device answers `skip — already handled` forever. Order
  210's doc 2 (`EEE312_Exp02.pdf`, 8 pages) stalled 15m at CUPS and never
  printed; `giveUpStalled` then let the banner print on the failed order.
- **Duplex `expected_sheets`** — `insertChunks` uses `ceilDiv(pages, perUp)` and
  ignores `DOUBLE_SIDED`, so a 10-page duplex chunk records 10 where 5 sheets
  emerge. Custom ranges record 0, so orders 474/476 ran with no expectation at
  all. Read by progress display and crash-resume, not billing.

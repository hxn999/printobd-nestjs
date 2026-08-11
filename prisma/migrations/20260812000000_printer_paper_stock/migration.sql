-- Printer paper stock: the backend learns how much paper a machine is holding,
-- refuses orders it cannot finish without dropping below a reserve, and
-- decrements the count once the order prints.
--
-- Purely additive: four columns, all with defaults or nullable, plus one index.
-- Nothing existing is altered, dropped or renamed, so the previous release's
-- code keeps running unchanged against this schema (prisma/MIGRATIONS.md,
-- expand/contract rule) -- it simply never reads or writes these columns, and a
-- printer sits at storedPages = 0 until someone loads it.
--
-- "Printer"."storedPages" defaults to 0 rather than to some optimistic number:
-- a printer whose stock nobody has entered must not silently pass the placement
-- check as though it were full. Shops set the real figure through
-- PATCH /api/printer/:id or POST /api/printer/:id/paper. Note this means every
-- existing printer stops accepting orders the moment the new code deploys until
-- its tray count is entered -- deliberate, and the alternative (defaulting high)
-- would make the feature a no-op nobody noticed was unconfigured.
--
-- "PrintOrder"."paperDeductedAt" is the exactly-once guard for the decrement,
-- not a timestamp anyone reads. NULL means "this order still owes its paper",
-- which is also what the placement check sums to decide what is already
-- committed -- so the backfill below matters: without it every order in history
-- would read as owing sheets it consumed months ago, and no printer would ever
-- have any paper available again.

-- AlterTable
ALTER TABLE "Printer" ADD COLUMN     "storedPages" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "minPageThreshold" INTEGER NOT NULL DEFAULT 30;

-- AlterTable
ALTER TABLE "PrintOrder" ADD COLUMN     "sheetsRequired" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "paperDeductedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "PrintOrder_printerId_status_paperDeductedAt_idx" ON "PrintOrder"("printerId", "status", "paperDeductedAt");

-- Backfill: orders that were already fulfilled before this feature existed are
-- marked settled, so they are not counted as owing paper they consumed long ago.
--
-- Idempotent by the WHERE clause (prisma/MIGRATIONS.md, #43): a second run
-- matches nothing, because the first run set paperDeductedAt on exactly these
-- rows. "createdAt" is used as the settlement time rather than now() so a
-- re-run of the whole history could not produce different data.
--
-- "sheetsRequired" is deliberately left at 0 for these rows -- it is only ever
-- read to size a deduction that has already happened here, and inventing a
-- retroactive sheet count for orders printed under unknown stock would be a
-- fiction the availability query would then treat as fact.
UPDATE "PrintOrder"
SET "paperDeductedAt" = "createdAt"
WHERE "status" IN ('PRINTED', 'SENT')
  AND "paperDeductedAt" IS NULL;

-- RECEIVED and AWAITING_PAYMENT orders are deliberately left NULL.
--
-- A RECEIVED order genuinely has not consumed its paper yet and should deduct
-- when it prints; it will deduct its backfilled sheetsRequired of 0, which
-- under-counts by exactly one queue's worth of paper on the deploy and then
-- never again. Marking them settled instead would be the same under-count with
-- a lie attached.
--
-- AWAITING_PAYMENT is excluded from the availability sum by the placement check
-- (an abandoned checkout must not hold paper hostage), so it reserves nothing
-- while it waits -- but if it is ever paid and printed, it must still be able
-- to deduct. Pre-marking it settled would close that door permanently.


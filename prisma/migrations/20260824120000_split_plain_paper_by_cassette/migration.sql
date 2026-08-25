-- Split the printer's plain-paper pool across the two physical cassettes the
-- machine actually feeds from, and start deducting it chunk by chunk instead
-- of once per order.
--
-- Until now "storedPlainPages" was one flat number and the print client never
-- chose a paper source at all -- every content page came from whatever tray
-- the CUPS queue defaulted to. The shop wants cassette 1 used until it runs
-- low and cassette 2 picked up after that, which needs two counts and a way
-- for the client to ask which one to use.
--
-- The per-chunk part is not an optimisation, it is what makes the feature
-- work. The client asks for a tray before each chunk; if stock only moved when
-- an order reached PRINTED, that answer could not change while the order was
-- still running and an order could never switch cassettes mid-way. So
-- "PrinterPaperConsumption" records each chunk as it prints and the cassette
-- columns fall as it goes. "PrintOrder"."paperDeductedAt" survives unchanged
-- as the exactly-once guard, but now settles only the remainder
-- ("plainSheetsRequired" - "plainSheetsConsumed"), which is zero whenever the
-- client reported everything it printed.
--
-- Purely additive (prisma/MIGRATIONS.md, expand/contract rule): five new
-- columns, one new table, plus a backfill. Nothing is altered, dropped or
-- renamed. "storedPlainPages" and "minPlainPageThreshold" stay in place AND
-- stay written by this release -- unlike the banner split, the previous
-- release's code is still able to read them and must keep working if
-- deploy.ps1 rolls the image back. They become dead weight to drop a release
-- later, once nothing can roll back to code that reads them.

-- AlterTable
ALTER TABLE "Printer"
  ADD COLUMN     "storedPlainPagesC1" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN     "storedPlainPagesC2" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN     "minPlainPageThresholdC1" INTEGER NOT NULL DEFAULT 30,
  ADD COLUMN     "plainCassetteCapacity" INTEGER NOT NULL DEFAULT 500;

-- AlterTable
ALTER TABLE "PrintOrder"
  ADD COLUMN     "plainSheetsConsumed" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "PrinterPaperConsumption" (
    "id" SERIAL NOT NULL,
    "printerId" INTEGER NOT NULL,
    "printOrderId" INTEGER NOT NULL,
    "idemKey" TEXT NOT NULL,
    "cassette" INTEGER NOT NULL,
    "sheets" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PrinterPaperConsumption_pkey" PRIMARY KEY ("id")
);

-- The dedupe guarantee. The client retries a failed report, and this index is
-- what stops the retry charging the cassette a second time.
CREATE UNIQUE INDEX "PrinterPaperConsumption_printerId_idemKey_key"
  ON "PrinterPaperConsumption"("printerId", "idemKey");

CREATE INDEX "PrinterPaperConsumption_printOrderId_idx"
  ON "PrinterPaperConsumption"("printOrderId");

ALTER TABLE "PrinterPaperConsumption"
  ADD CONSTRAINT "PrinterPaperConsumption_printerId_fkey"
  FOREIGN KEY ("printerId") REFERENCES "Printer"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "PrinterPaperConsumption"
  ADD CONSTRAINT "PrinterPaperConsumption_printOrderId_fkey"
  FOREIGN KEY ("printOrderId") REFERENCES "PrintOrder"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill: an existing printer's whole plain stock is physically sitting in
-- its cassettes right now, and the operator has told us it is one pool. Put it
-- all in cassette 1 -- the tray the client prefers anyway -- rather than
-- guessing a split that no one has counted. Cassette 2 starts at 0 and is
-- entered through POST /api/printer/:id/paper with cassette=2, the same way
-- banner stock was entered when that pool was introduced.
--
-- Idempotent by the WHERE clause (prisma/MIGRATIONS.md, #43): once a row's C1
-- column holds anything, or there was no plain stock to carry over, a re-run
-- matches nothing.
UPDATE "Printer"
SET "storedPlainPagesC1" = "storedPlainPages"
WHERE "storedPlainPagesC1" = 0
  AND "storedPlainPages" != 0;

UPDATE "Printer"
SET "minPlainPageThresholdC1" = "minPlainPageThreshold"
WHERE "minPlainPageThresholdC1" = 30
  AND "minPlainPageThreshold" != 30;

-- "plainSheetsConsumed" needs no backfill. Its default of 0 is already correct
-- for every existing order: orders still open have had nothing deducted yet,
-- and orders already settled carry a non-null "paperDeductedAt", which stops
-- the placement check and updateStatuses looking at them at all.

-- Per-printer, per-day order serial numbers ("08-100", "08-101", ...).
--
-- The serial is minted when a payment is verified, not when the order row is
-- created, so these columns stay NULL for abandoned checkouts and for every
-- order that predates this migration. There is nothing to backfill: a serial is
-- a counter-desk artifact, and historical orders never had one.

-- AlterTable
ALTER TABLE "PrintOrder"
  ADD COLUMN "serialDate" DATE,
  ADD COLUMN "serialSeq"  INTEGER,
  ADD COLUMN "serialNo"   TEXT;

-- CreateTable
CREATE TABLE "PrintOrderSerialCounter" (
    "printerId"  INTEGER NOT NULL,
    "serialDate" DATE NOT NULL,
    "lastSeq"    INTEGER NOT NULL,

    CONSTRAINT "PrintOrderSerialCounter_pkey" PRIMARY KEY ("printerId","serialDate")
);

-- CreateIndex
-- Belt and braces around the counter: even if a bad code path handed out a
-- duplicate sequence, the database refuses to store it.
CREATE UNIQUE INDEX "PrintOrder_printerId_serialDate_serialSeq_key"
  ON "PrintOrder"("printerId", "serialDate", "serialSeq");

-- CreateIndex
CREATE INDEX "PrintOrder_printerId_serialDate_idx"
  ON "PrintOrder"("printerId", "serialDate");

-- AddForeignKey
ALTER TABLE "PrintOrderSerialCounter"
  ADD CONSTRAINT "PrintOrderSerialCounter_printerId_fkey"
  FOREIGN KEY ("printerId") REFERENCES "Printer"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

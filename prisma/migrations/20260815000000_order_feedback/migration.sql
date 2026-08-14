-- Customer feedback, linked to the order it is about.
--
-- Until now nothing a customer thought about a print reached this system. A
-- failed upload, a payment that stalled, a jammed tray -- all of it invisible
-- unless someone wrote in. This table is the other end of that: a rating, an
-- optional sentence, and a fixed multi-select that turns "bad experience" into
-- something groupable (UPLOAD_FAILED forty times last week is a bug report;
-- "how was your experience" is not).
--
-- Purely additive: one new type and one new table, referenced by nothing that
-- already exists, so the previous release's code runs unchanged against this
-- schema (prisma/MIGRATIONS.md, expand/contract rule).
--
-- Creating a new enum type and using it in the same migration is safe. The
-- "unsafe use of new value of enum type" restriction that
-- 20260728030000_print_order_awaiting_payment_status had to split in two
-- applies to adding a value to an *existing* type, not to creating one. A
-- thirteenth FeedbackTag later will need its own migration.
--
-- Every column but "rating" is nullable, including "printOrderId". The dialog
-- is deliberately short and the form is open to guests who may have no order
-- at all; a NOT NULL here would turn each of those into a rejected submission,
-- which is the one outcome this feature cannot afford.

-- CreateEnum
CREATE TYPE "FeedbackTag" AS ENUM ('UPLOAD_FAILED', 'PAYMENT_PROBLEM', 'TOO_SLOW', 'PRINTER_PROBLEM', 'FORMATTING_PROBLEM', 'CONFUSING', 'FAST', 'EASY_TO_USE', 'CONVENIENT', 'PRICE', 'PRINT_QUALITY', 'OTHER');

-- CreateTable
CREATE TABLE "Feedback" (
    "id" SERIAL NOT NULL,
    "rating" INTEGER NOT NULL,
    "message" TEXT,
    "tags" "FeedbackTag"[],
    "printOrderId" INTEGER,
    "isFirstOrder" BOOLEAN,
    "userId" INTEGER,
    "anonId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Feedback_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Feedback_createdAt_idx" ON "Feedback"("createdAt");

-- CreateIndex
CREATE INDEX "Feedback_rating_idx" ON "Feedback"("rating");

-- CreateIndex
CREATE INDEX "Feedback_printOrderId_idx" ON "Feedback"("printOrderId");

-- AddForeignKey
-- ON DELETE SET NULL on both, not CASCADE: deleting the order a complaint is
-- about must not delete the complaint.
ALTER TABLE "Feedback" ADD CONSTRAINT "Feedback_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Feedback" ADD CONSTRAINT "Feedback_printOrderId_fkey" FOREIGN KEY ("printOrderId") REFERENCES "PrintOrder"("id") ON DELETE SET NULL ON UPDATE CASCADE;

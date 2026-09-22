-- Drop what 20260824120000_split_plain_paper_by_cassette added.
--
-- b0489c4 ("Revert the per-cassette paper work, which prod is already
-- without") reverted the code but deliberately left this migration applied,
-- because deploy.ps1 rolls back the *image* on a failed health check, never
-- the database, and rolling the image back to prod-b4c12f5 on 2026-09-01 left
-- these columns and this table sitting unused rather than unsafe to keep.
-- That is the expand/contract rule working as intended: the drop waits for a
-- release where nothing can roll back to code that still reads them, and this
-- is that release -- schema.prisma has matched b4c12f5 for two weeks with
-- nothing else queued to reintroduce the columns.
--
-- The feature itself is not abandoned: 62f22bb and a4b90d6 stay in history on
-- feat/per-cassette-paper, ready to re-land, migration and all, once
-- multi-page printing is fixed.

-- DropForeignKey
ALTER TABLE "PrinterPaperConsumption" DROP CONSTRAINT "PrinterPaperConsumption_printerId_fkey";
ALTER TABLE "PrinterPaperConsumption" DROP CONSTRAINT "PrinterPaperConsumption_printOrderId_fkey";

-- DropTable
DROP TABLE "PrinterPaperConsumption";

-- AlterTable
ALTER TABLE "Printer"
  DROP COLUMN "storedPlainPagesC1",
  DROP COLUMN "storedPlainPagesC2",
  DROP COLUMN "minPlainPageThresholdC1",
  DROP COLUMN "plainCassetteCapacity";

-- AlterTable
ALTER TABLE "PrintOrder" DROP COLUMN "plainSheetsConsumed";

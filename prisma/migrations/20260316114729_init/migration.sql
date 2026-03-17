-- AlterTable
ALTER TABLE "FileProcess" ADD COLUMN     "anonId" TEXT,
ALTER COLUMN "inkCoveragePct" SET DEFAULT 11,
ALTER COLUMN "totalPages" SET DEFAULT 1;

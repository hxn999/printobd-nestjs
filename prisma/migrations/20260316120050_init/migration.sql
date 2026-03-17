/*
  Warnings:

  - The `inkCoveragePct` column on the `FileProcess` table would be dropped and recreated. This will lead to data loss if there is data in the column.
  - Made the column `totalPages` on table `FileProcess` required. This step will fail if there are existing NULL values in that column.

*/
-- AlterTable
ALTER TABLE "FileProcess" DROP COLUMN "inkCoveragePct",
ADD COLUMN     "inkCoveragePct" DOUBLE PRECISION[] DEFAULT ARRAY[11]::DOUBLE PRECISION[],
ALTER COLUMN "totalPages" SET NOT NULL;

/*
  Warnings:

  - You are about to drop the column `fileUrl` on the `Print` table. All the data in the column will be lost.
  - You are about to drop the column `remainingPrintingOptions` on the `Print` table. All the data in the column will be lost.
  - You are about to drop the column `totalPages` on the `Print` table. All the data in the column will be lost.
  - A unique constraint covering the columns `[fileProcessId]` on the table `Print` will be added. If there are existing duplicate values, this will fail.
  - Added the required column `fileProcessId` to the `Print` table without a default value. This is not possible if the table is not empty.

*/
-- CreateEnum
CREATE TYPE "FileProcessStatus" AS ENUM ('PROCESSING', 'DONE', 'FAILED');

-- AlterTable
ALTER TABLE "Print" DROP COLUMN "fileUrl",
DROP COLUMN "remainingPrintingOptions",
DROP COLUMN "totalPages",
ADD COLUMN     "fileProcessId" INTEGER NOT NULL;

-- CreateTable
CREATE TABLE "FileProcess" (
    "id" SERIAL NOT NULL,
    "jobId" TEXT NOT NULL,
    "fileUrl" TEXT NOT NULL,
    "inkCoveragePct" DOUBLE PRECISION,
    "totalPages" INTEGER,
    "status" "FileProcessStatus" NOT NULL DEFAULT 'PROCESSING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FileProcess_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "FileProcess_jobId_key" ON "FileProcess"("jobId");

-- CreateIndex
CREATE UNIQUE INDEX "Print_fileProcessId_key" ON "Print"("fileProcessId");

-- AddForeignKey
ALTER TABLE "Print" ADD CONSTRAINT "Print_fileProcessId_fkey" FOREIGN KEY ("fileProcessId") REFERENCES "FileProcess"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Adds an owner to FileProcess so every read/write path can be scoped to the
-- caller. Additive only (nullable columns + indexes), so the previous image keeps
-- working against this schema and the deploy stays rollback-safe.
--
-- Existing rows keep userId = NULL and whatever anonId they were created with;
-- rows with neither are unreachable by the new owner-scoped queries, which is the
-- intended outcome for records that never had a verifiable owner.

-- AlterTable
ALTER TABLE "FileProcess" ADD COLUMN "userId" INTEGER;
ALTER TABLE "FileProcess" ADD COLUMN "fileName" TEXT;

-- CreateIndex
CREATE INDEX "FileProcess_userId_idx" ON "FileProcess"("userId");

-- CreateIndex
CREATE INDEX "FileProcess_anonId_idx" ON "FileProcess"("anonId");

-- AddForeignKey
ALTER TABLE "FileProcess" ADD CONSTRAINT "FileProcess_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

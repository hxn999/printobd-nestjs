-- Stops storing permanent public URLs for customer documents. `fileKey` holds the
-- R2 object key; download URLs are presigned per request and expire in minutes.
--
-- ROLLBACK NOTE (expand phase): `fileUrl` becomes nullable and the new image stops
-- writing it. Rows created by the new image therefore have fileUrl = NULL, and the
-- previous image reads that column as non-null. A rollback is safe for every row
-- that already existed, but rows uploaded during the new image's window would need
-- fileKey -> fileUrl backfilled before rolling back. Contract phase (dropping
-- fileUrl entirely) must wait until no image reads it.

-- AlterTable
ALTER TABLE "FileProcess" ADD COLUMN "fileKey" TEXT;
ALTER TABLE "FileProcess" ALTER COLUMN "fileUrl" DROP NOT NULL;

-- Backfill fileKey for existing rows by stripping the public base URL prefix.
-- Best-effort: rows whose fileUrl does not match the expected shape keep
-- fileKey = NULL and continue to be served via the legacy fileUrl path.
UPDATE "FileProcess"
SET "fileKey" = substring("fileUrl" from position('/uploads/' in "fileUrl") + 1)
WHERE "fileUrl" IS NOT NULL
  AND position('/uploads/' in "fileUrl") > 0
  AND "fileKey" IS NULL;

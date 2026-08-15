-- Split the printer's single paper pool into two independent pools: plain
-- pages and blue banner pages. Every order draws exactly one blue banner
-- sheet (see BANNER_SHEETS) in addition to whatever plain pages it prints;
-- until now both were drawn from the same "storedPages" column and there was
-- no way to set a reserve for the banner supply on its own.
--
-- Purely additive: six new columns, all with defaults, plus a backfill.
-- Nothing existing is altered, dropped or renamed (prisma/MIGRATIONS.md,
-- expand/contract rule) -- "storedPages", "minPageThreshold" and
-- "sheetsRequired" stay in place but the application stops reading and
-- writing them as of this release. They are dead weight to be dropped in a
-- later migration once nothing can roll back to code that still uses them.
--
-- "Printer"."storedPlainPages"/"minPlainPageThreshold" and
-- "Printer"."storedBannerPages"/"minBannerPageThreshold" are backfilled from
-- the columns they replace so an existing printer's plain-page stock and
-- reserve carry over unchanged. "storedBannerPages" has no prior data to
-- carry over -- it starts at 0, same as "storedPages" did when that column
-- was introduced, so every existing printer stops accepting orders until its
-- banner stock is entered through POST /api/printer/:id/banner-paper. This is
-- deliberate: see the DEPLOY_CHECKLIST for this feature.

-- AlterTable
ALTER TABLE "Printer"
  ADD COLUMN     "storedPlainPages" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN     "minPlainPageThreshold" INTEGER NOT NULL DEFAULT 30,
  ADD COLUMN     "storedBannerPages" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN     "minBannerPageThreshold" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "PrintOrder"
  ADD COLUMN     "plainSheetsRequired" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN     "bannerSheetsRequired" INTEGER NOT NULL DEFAULT 1;

-- Backfill: copy the plain-page stock and reserve forward onto the new
-- columns so existing printers do not silently drop to zero.
--
-- Idempotent by the WHERE clause (prisma/MIGRATIONS.md, #43): once a row's
-- new column has been set to a non-default value, or the old column is
-- already 0, a re-run matches nothing further to copy.
UPDATE "Printer"
SET "storedPlainPages" = "storedPages"
WHERE "storedPlainPages" = 0
  AND "storedPages" != 0;

UPDATE "Printer"
SET "minPlainPageThreshold" = "minPageThreshold"
WHERE "minPlainPageThreshold" = 30
  AND "minPageThreshold" != 30;

-- Backfill: recover the plain-sheet count each open order already committed
-- to, minus the one banner sheet that used to be folded into
-- "sheetsRequired". Every order created under the old code named at least
-- one print, so "sheetsRequired" was always >= 2 (>=1 plain sheet + the
-- banner) -- GREATEST guards the arithmetic anyway rather than assuming it.
--
-- "bannerSheetsRequired" needs no backfill: its column default of 1 already
-- matches what every existing order actually consumed.
UPDATE "PrintOrder"
SET "plainSheetsRequired" = GREATEST("sheetsRequired" - 1, 0)
WHERE "plainSheetsRequired" = 0
  AND "sheetsRequired" > 0;

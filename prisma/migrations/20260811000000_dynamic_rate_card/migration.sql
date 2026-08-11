-- Dynamic pricing: the rate card moves out of src/lib/cost.ts and into the
-- database, editable through /api/pricing.
--
-- Purely additive: two CREATE TABLEs plus one nullable column on PrintOrder.
-- Nothing existing is altered, dropped or renamed, so the previous release's
-- code keeps running unchanged against this schema (prisma/MIGRATIONS.md,
-- expand/contract rule) -- it simply keeps using its compiled-in constants.
--
-- "RateCard"."active" is BOOLEAN NULL, never false, with a plain unique index.
-- Postgres allows many NULLs but only one true in a unique index, so "exactly
-- one active rate card" is enforced here rather than in the service, and two
-- concurrent activations produce a P2002 instead of two live price lists. The
-- alternative -- a partial unique index on a NOT NULL boolean -- is not
-- expressible in schema.prisma and would fail deploy.ps1's drift check.
--
-- No seed data is written here. The initial card is created by prisma/seed.ts,
-- which is idempotent and must not overwrite prices someone set in production.

-- AlterTable
ALTER TABLE "PrintOrder" ADD COLUMN     "rateCardId" INTEGER;

-- CreateTable
CREATE TABLE "RateCard" (
    "id" SERIAL NOT NULL,
    "active" BOOLEAN,
    "platformFee" INTEGER NOT NULL,
    "tier0MaxPct" INTEGER NOT NULL,
    "tier1MaxPct" INTEGER NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "activatedAt" TIMESTAMP(3),
    "createdById" INTEGER,

    CONSTRAINT "RateCard_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RateCardRate" (
    "id" SERIAL NOT NULL,
    "rateCardId" INTEGER NOT NULL,
    "printColor" "PrintColor" NOT NULL,
    "sides" "PrintSides" NOT NULL,
    "tier" INTEGER NOT NULL,
    "rate" DECIMAL(10,2) NOT NULL,

    CONSTRAINT "RateCardRate_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "RateCard_active_key" ON "RateCard"("active");

-- CreateIndex
CREATE UNIQUE INDEX "RateCardRate_rateCardId_printColor_sides_tier_key" ON "RateCardRate"("rateCardId", "printColor", "sides", "tier");

-- AddForeignKey
ALTER TABLE "PrintOrder" ADD CONSTRAINT "PrintOrder_rateCardId_fkey" FOREIGN KEY ("rateCardId") REFERENCES "RateCard"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RateCard" ADD CONSTRAINT "RateCard_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RateCardRate" ADD CONSTRAINT "RateCardRate_rateCardId_fkey" FOREIGN KEY ("rateCardId") REFERENCES "RateCard"("id") ON DELETE CASCADE ON UPDATE CASCADE;

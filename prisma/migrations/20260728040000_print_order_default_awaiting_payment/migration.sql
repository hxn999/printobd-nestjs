-- Second half of docs/hardening-plan.md #5 — see 20260728030000 for why the enum
-- value had to be added in a separate migration.

-- AlterTable
ALTER TABLE "PrintOrder" ALTER COLUMN "status" SET DEFAULT 'AWAITING_PAYMENT';

-- Backfill: orders still sitting in RECEIVED that never had a verified payment
-- were never actually paid — RECEIVED was simply the created state. Move them to
-- the honest state so the printer queue and the status column agree.
--
-- Deliberately scoped to RECEIVED only. PRINTED and SENT orders have been
-- fulfilled whatever the payment record says; rewriting them would rewrite
-- history and could pull a job out from under a shop mid-run.
UPDATE "PrintOrder" o
SET "status" = 'AWAITING_PAYMENT'
WHERE o."status" = 'RECEIVED'
  AND NOT EXISTS (
    SELECT 1 FROM "payment_transaction" p
    WHERE p."printOrderId" = o."id" AND p."status" = 'SUCCESS'
  );

-- ROLLBACK NOTE (expand/contract, #42): both statements are additive in effect.
-- The previous image writes status = 'RECEIVED' explicitly on create rather than
-- relying on the column default, so it continues to work unchanged against this
-- schema. Rolling back leaves backfilled rows in AWAITING_PAYMENT, which the old
-- image cannot produce but reads without error.

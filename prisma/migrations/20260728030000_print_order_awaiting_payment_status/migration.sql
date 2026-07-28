-- Adds the created state for a print order. An order is unfulfillable until a
-- verified payment promotes it to RECEIVED; see docs/hardening-plan.md #5.
--
-- WHY THIS IS ITS OWN MIGRATION: Postgres will not let a newly added enum value
-- be *used* in the same transaction that adds it, and Prisma wraps each
-- migration file in one transaction. Merging this with the SET DEFAULT /
-- backfill in 20260728040000 fails on a fresh `prisma migrate deploy` with
-- "unsafe use of new value of enum type". Keep them separate.

-- AlterEnum
ALTER TYPE "PrintOrderStatus" ADD VALUE 'AWAITING_PAYMENT';

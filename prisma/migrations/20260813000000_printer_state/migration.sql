-- Printer kill switch: an operator can take a machine out of service and have
-- the website stop sending it work.
--
-- Until now the only "off" a printer had was `connectedUserId = null`, which is
-- incidental (no operator account linked) rather than deliberate, and clearing
-- it breaks fulfilment outright -- both findPrinterOrders and updateStatuses key
-- off that column, so an order placed against such a printer could never be
-- printed *or* cancelled.
--
-- Purely additive: one new enum type and one column with a default, so the
-- previous release's code runs unchanged against this schema
-- (prisma/MIGRATIONS.md, expand/contract rule) -- it simply never reads `state`
-- and every printer behaves exactly as it does today.
--
-- Creating a new enum type and using it in the same migration is safe. The
-- restriction prisma/MIGRATIONS.md warns about ("unsafe use of new value of
-- enum type", the two-migration dance that
-- 20260728030000_print_order_awaiting_payment_status split) applies to adding a
-- value to an *existing* type, not to creating one.
--
-- DEFAULT 'ONLINE' and no backfill: every existing row takes the default, and
-- unlike 20260812000000_printer_paper_stock this must not change the behaviour
-- of a single printer on deploy. A kill switch that fires itself on install is
-- not a kill switch.

-- CreateEnum
CREATE TYPE "PrinterState" AS ENUM ('ONLINE', 'DRAINING', 'OFFLINE');

-- AlterTable
ALTER TABLE "Printer" ADD COLUMN     "state" "PrinterState" NOT NULL DEFAULT 'ONLINE';

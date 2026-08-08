import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  FIRST_SERIAL_SEQ,
  formatSerial,
  serialDayParts,
} from 'src/lib/util/order-serial';

/**
 * Mints the counter-facing order number, "DD-XXX".
 *
 * This lives in its own provider rather than on PrintOrderService because
 * PrintOrderService already depends on PaymentsService, and payment settlement is
 * what triggers the mint — putting the method there would close a module cycle.
 * This service depends on nothing but Prisma.
 */
@Injectable()
export class OrderSerialService {
  private readonly logger = new Logger(OrderSerialService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Assign the next serial for the order's printer and today's local date.
   *
   * Idempotent: an order that already carries a serial keeps it. A gateway can
   * deliver both a browser callback and an IPN for the same transaction, and
   * neither may renumber an order the counter staff have already been told about.
   *
   * Returns the serial, or null if it could not be minted.
   */
  async assignSerial(printOrderId: number): Promise<string | null> {
    const order = await this.prisma.printOrder.findUnique({
      where: { id: printOrderId },
      select: { id: true, printerId: true, serialNo: true },
    });

    if (!order) {
      this.logger.error(
        `Cannot assign serial: order ${printOrderId} not found`,
      );
      return null;
    }

    if (order.serialNo) {
      return order.serialNo;
    }

    const { dateOnly, day } = serialDayParts();

    return this.prisma.$transaction(async (tx) => {
      // One statement, one row lock, no read-then-write gap. Prisma's `upsert`
      // would split this into a select and a write, and two payments settling
      // for the same printer in the same instant would both read the same
      // `lastSeq` and hand out the same number.
      const rows = await tx.$queryRaw<{ lastSeq: number }[]>`
        INSERT INTO "PrintOrderSerialCounter" ("printerId", "serialDate", "lastSeq")
        VALUES (${order.printerId}, ${dateOnly}::date, ${FIRST_SERIAL_SEQ})
        ON CONFLICT ("printerId", "serialDate")
        DO UPDATE SET "lastSeq" = "PrintOrderSerialCounter"."lastSeq" + 1
        RETURNING "lastSeq"
      `;

      const seq = rows[0]?.lastSeq;

      if (typeof seq !== 'number') {
        this.logger.error(
          `Counter returned no sequence for order ${printOrderId}`,
        );
        return null;
      }

      const serialNo = formatSerial(day, seq);

      // `serialNo: null` in the where clause: if a concurrent settlement won the
      // race and already numbered this order, write nothing rather than
      // overwrite. `updateMany` because a conditional update on a non-unique
      // predicate cannot use `update` (which would throw on zero rows).
      const { count } = await tx.printOrder.updateMany({
        where: { id: order.id, serialNo: null },
        data: { serialDate: dateOnly, serialSeq: seq, serialNo },
      });

      if (count === 0) {
        this.logger.warn(
          `Order ${printOrderId} was numbered concurrently; kept the existing serial`,
        );
        const current = await tx.printOrder.findUnique({
          where: { id: order.id },
          select: { serialNo: true },
        });
        return current?.serialNo ?? null;
      }

      return serialNo;
    });
  }
}

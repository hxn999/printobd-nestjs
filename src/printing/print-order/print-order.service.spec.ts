import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { getMetadataStorage } from 'class-validator';
import { PrintOrderService } from './print-order.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { PaymentsService } from 'src/payments/payments.service';
import { PrintOrderStatus } from './dto/update-order-status.dto';
import { CreatePrintOrderDto } from './dto/create-print-order.dto';

/**
 * Guards docs/hardening-plan.md #5 (payment gating) and #7 (ownership from the
 * session, never the request body). The assertions below are about the exact
 * `data`/`where` Prisma is handed: that is where both controls live.
 */
describe('PrintOrderService (payment gating)', () => {
  let service: PrintOrderService;
  let prisma: any;
  let payments: { createPaymentSession: jest.Mock };

  const fileProcess = {
    id: 1,
    status: 'DONE',
    totalPages: 2,
    inkCoveragePct: [10, 10],
  };

  const dto: any = {
    printerId: 5,
    name: 'order',
    prints: [{ fileProcessId: 1, name: 'doc' }],
  };

  const user = { userId: 7, anonId: null };
  const guest = { userId: null, anonId: 'guest-a' };

  beforeEach(async () => {
    prisma = {
      fileProcess: { findMany: jest.fn().mockResolvedValue([fileProcess]) },
      printOrder: {
        create: jest.fn(),
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        update: jest.fn().mockResolvedValue({}),
      },
      printer: { findUnique: jest.fn().mockResolvedValue({ id: 5 }) },
      $transaction: jest.fn(),
    };
    // The real create() runs its work inside $transaction(async tx => ...).
    prisma.$transaction.mockImplementation((arg: any) =>
      typeof arg === 'function' ? arg(prisma) : Promise.all(arg),
    );
    prisma.printOrder.create.mockResolvedValue({ id: 42, prints: [{ id: 1 }] });

    payments = {
      createPaymentSession: jest.fn().mockResolvedValue({
        payment_id: 9,
        tran_id: 'TRAN',
        gateway_page_url: 'https://gw/pay',
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PrintOrderService,
        { provide: PrismaService, useValue: prisma },
        { provide: PaymentsService, useValue: payments },
        { provide: ConfigService, useValue: { get: jest.fn() } },
      ],
    }).compile();

    service = module.get(PrintOrderService);
  });

  describe('create', () => {
    it('creates the order as AWAITING_PAYMENT, never as RECEIVED', async () => {
      await service.create(dto, user);

      const data = prisma.printOrder.create.mock.calls[0][0].data;
      expect(data.status).toBe('AWAITING_PAYMENT');
      expect(data.status).not.toBe('RECEIVED');
    });

    it('still returns the gateway url the client must follow', async () => {
      await expect(service.create(dto, user)).resolves.toMatchObject({
        orderId: 42,
        gateway_url: 'https://gw/pay',
      });
    });

    it('fails the request when the payment session cannot be opened', async () => {
      payments.createPaymentSession.mockRejectedValue(new Error('gateway down'));

      await expect(service.create(dto, user)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('refuses files that are still processing', async () => {
      prisma.fileProcess.findMany.mockResolvedValue([
        { ...fileProcess, status: 'PROCESSING' },
      ]);

      await expect(service.create(dto, user)).rejects.toThrow(
        BadRequestException,
      );
      expect(prisma.printOrder.create).not.toHaveBeenCalled();
    });
  });

  /**
   * #7. `userId`/`anonId` used to come off the request body and be written
   * straight to the row, so an order could be attached to any account or any
   * guest session.
   */
  describe('create — ownership', () => {
    it('stamps the signed-in caller and clears anonId', async () => {
      await service.create(dto, user);

      const data = prisma.printOrder.create.mock.calls[0][0].data;
      expect(data.userId).toBe(7);
      expect(data.anonId).toBeNull();
    });

    it('ignores userId and anonId smuggled in the body', async () => {
      await service.create(
        { ...dto, userId: 999, anonId: 'somebody-else' } as any,
        guest,
      );

      const data = prisma.printOrder.create.mock.calls[0][0].data;
      expect(data.userId).toBeNull();
      expect(data.anonId).toBe('guest-a');
    });

    it('refuses a caller with no identity at all before touching the DB', async () => {
      await expect(service.create(dto, {})).rejects.toThrow(ForbiddenException);

      expect(prisma.fileProcess.findMany).not.toHaveBeenCalled();
      expect(prisma.printOrder.create).not.toHaveBeenCalled();
    });

    it('only builds an order from files the caller owns', async () => {
      await service.create(dto, guest);

      expect(prisma.fileProcess.findMany.mock.calls[0][0].where).toEqual({
        id: { in: [1] },
        userId: null,
        anonId: 'guest-a',
      });
    });

    it("404s a file that exists but belongs to somebody else", async () => {
      // The scoped read simply returns nothing for a foreign id.
      prisma.fileProcess.findMany.mockResolvedValue([]);

      await expect(service.create(dto, user)).rejects.toThrow(NotFoundException);
      expect(prisma.printOrder.create).not.toHaveBeenCalled();
    });

    it('passes the session — not a caller-named id — to the payment service', async () => {
      await service.create(dto, guest);

      expect(payments.createPaymentSession.mock.calls[0][0]).toMatchObject({
        owner: guest,
        printOrderId: 42,
      });
      expect(
        payments.createPaymentSession.mock.calls[0][0],
      ).not.toHaveProperty('userId');
    });

    it('accepts two prints of the same file', async () => {
      // The distinct-id check: comparing against the raw id list made a repeated
      // fileProcessId look like a missing record.
      await service.create(
        {
          ...dto,
          prints: [
            { fileProcessId: 1, name: 'a' },
            { fileProcessId: 1, name: 'b' },
          ],
        } as any,
        user,
      );

      expect(prisma.printOrder.create).toHaveBeenCalled();
    });
  });

  describe('read paths are owner-scoped', () => {
    it('scopes findMine to the signed-in user', async () => {
      await service.findMine(user);

      expect(prisma.printOrder.findMany.mock.calls[0][0].where).toEqual({
        userId: 7,
      });
    });

    it('scopes findMine to unclaimed rows for a guest', async () => {
      await service.findMine(guest);

      expect(prisma.printOrder.findMany.mock.calls[0][0].where).toEqual({
        userId: null,
        anonId: 'guest-a',
      });
    });

    it('refuses findMine with no identity rather than listing everything', async () => {
      await expect(service.findMine({})).rejects.toThrow(ForbiddenException);
      expect(prisma.printOrder.findMany).not.toHaveBeenCalled();
    });

    it('clamps the page size so a listing cannot dump the table', async () => {
      await service.findMine(user, 1, 100000);

      expect(prisma.printOrder.findMany.mock.calls[0][0].take).toBe(100);
    });

    it('lets findOne see the caller’s own order or one they print, nothing else', async () => {
      await expect(service.findOne(1, user)).rejects.toThrow(NotFoundException);

      const where = prisma.printOrder.findFirst.mock.calls[0][0].where;
      expect(where.id).toBe(1);
      expect(where.OR).toEqual([
        { userId: 7 },
        {
          printer: { connectedUserId: 7 },
          payments: { some: { status: 'SUCCESS' } },
        },
      ]);
    });

    it('gives a guest no printer branch in findOne', async () => {
      await expect(service.findOne(1, guest)).rejects.toThrow(NotFoundException);

      const where = prisma.printOrder.findFirst.mock.calls[0][0].where;
      expect(where.OR).toBeUndefined();
      expect(where).toEqual({ id: 1, userId: null, anonId: 'guest-a' });
    });
  });

  describe('findPrinterOrders', () => {
    it('requires both a SUCCESS payment and a non-AWAITING_PAYMENT status', async () => {
      await service.findPrinterOrders(7);

      expect(prisma.printOrder.findMany.mock.calls[0][0].where).toEqual({
        printerId: 5,
        status: { not: 'AWAITING_PAYMENT' },
        payments: { some: { status: 'SUCCESS' } },
      });
    });
  });

  describe('updateStatuses', () => {
    const updates = { orderStatus: [{ id: 1, status: 'PRINTED' as any }] };

    it('refuses to move an order that is awaiting payment', async () => {
      prisma.printOrder.findMany.mockResolvedValue([
        { id: 1, printerId: 5, status: 'AWAITING_PAYMENT' },
      ]);

      await expect(service.updateStatuses(7, updates)).rejects.toThrow(
        ForbiddenException,
      );
      expect(prisma.printOrder.update).not.toHaveBeenCalled();
    });

    it('is all-or-nothing — one unpaid order blocks the whole batch', async () => {
      prisma.printOrder.findMany.mockResolvedValue([
        { id: 1, printerId: 5, status: 'RECEIVED' },
        { id: 2, printerId: 5, status: 'AWAITING_PAYMENT' },
      ]);

      await expect(
        service.updateStatuses(7, {
          orderStatus: [
            { id: 1, status: 'PRINTED' as any },
            { id: 2, status: 'PRINTED' as any },
          ],
        }),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.printOrder.update).not.toHaveBeenCalled();
    });

    it("still refuses another printer's orders", async () => {
      prisma.printOrder.findMany.mockResolvedValue([
        { id: 1, printerId: 99, status: 'RECEIVED' },
      ]);

      await expect(service.updateStatuses(7, updates)).rejects.toThrow(
        ForbiddenException,
      );
      expect(prisma.printOrder.update).not.toHaveBeenCalled();
    });

    it('updates a paid order', async () => {
      prisma.printOrder.findMany.mockResolvedValue([
        { id: 1, printerId: 5, status: 'RECEIVED' },
      ]);

      await expect(service.updateStatuses(7, updates)).resolves.toEqual({
        success: true,
        updatedCount: 1,
      });
      expect(prisma.printOrder.update).toHaveBeenCalledTimes(1);
    });
  });

  it('does not accept userId or anonId on the create DTO', () => {
    // The service ignores them, but if either field is validated again some
    // future handler will read it back off the DTO and the hole returns.
    const validated = new Set(
      getMetadataStorage()
        .getTargetValidationMetadatas(
          CreatePrintOrderDto,
          CreatePrintOrderDto.name,
          false,
          false,
        )
        .map((m) => m.propertyName),
    );

    expect(validated.has('printerId')).toBe(true);
    expect(validated.has('userId')).toBe(false);
    expect(validated.has('anonId')).toBe(false);
  });

  it('does not expose AWAITING_PAYMENT as a status a printer may set', () => {
    // The @IsEnum on OrderStatusUpdateDto is what rejects it at the edge; if
    // someone adds the member "for completeness" this test fails first.
    expect(Object.values(PrintOrderStatus)).not.toContain('AWAITING_PAYMENT');
  });
});

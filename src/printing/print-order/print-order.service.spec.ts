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
import { DeviceIdentityService } from 'src/devices/device-identity.service';
import { PrintOrderStatus } from './dto/update-order-status.dto';
import {
  CreatePrintOrderDto,
  MAX_PRINTS_PER_ORDER,
} from './dto/create-print-order.dto';
import { MAX_PAGES_PER_SLIDE, PLATFORM_FEE } from 'src/lib/cost';

/**
 * Guards docs/hardening-plan.md #5 (payment gating) and #7 (ownership from the
 * session, never the request body). The assertions below are about the exact
 * `data`/`where` Prisma is handed: that is where both controls live.
 */
describe('PrintOrderService (payment gating)', () => {
  let service: PrintOrderService;
  let prisma: any;
  let payments: { createPaymentSession: jest.Mock };
  let deviceIdentity: { resolve: jest.Mock; resolvePrinterId: jest.Mock };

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
      // Resolves whatever ids the scoped lookup asks for, so a multi-print test
      // does not have to restate the fixture. Tests that need "not yours"
      // override this with mockResolvedValue([]).
      fileProcess: {
        findMany: jest.fn(({ where }: any) =>
          Promise.resolve(
            (where.id.in as number[]).map((id) => ({ ...fileProcess, id })),
          ),
        ),
      },
      printOrder: {
        create: jest.fn(),
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        update: jest.fn().mockResolvedValue({}),
        delete: jest.fn().mockResolvedValue({}),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      print: { findMany: jest.fn().mockResolvedValue([]) },
      printOrderProgress: { upsert: jest.fn().mockResolvedValue({}) },
      printer: {
        findUnique: jest.fn().mockResolvedValue({ id: 5, connectedUserId: 9 }),
      },
      $transaction: jest.fn(),
    };
    // The real create() runs its work inside $transaction(async tx => ...).
    prisma.$transaction.mockImplementation((arg: any) =>
      typeof arg === 'function' ? arg(prisma) : Promise.all(arg),
    );
    prisma.printOrder.create.mockResolvedValue({ id: 42, prints: [{ id: 1 }] });

    deviceIdentity = {
      // Printer 5 matches the `printer.findUnique` fixture above, so a progress
      // report from this device lines up with the orders that printer owns.
      resolve: jest.fn().mockResolvedValue({ id: 3, printerId: 5 }),
      resolvePrinterId: jest.fn().mockResolvedValue(5),
    };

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
        {
          provide: DeviceIdentityService,
          useValue: deviceIdentity,
        },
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
      payments.createPaymentSession.mockRejectedValue(
        new Error('gateway down'),
      );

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
   * Tier 4's order-level half: the per-side arithmetic is covered exhaustively
   * in src/lib/cost.spec.ts; what can only be seen from here is that the flat
   * fee is charged once per *order* and that an unpriceable print takes the
   * whole order down instead of being written at 0 Tk.
   */
  describe('create — order pricing', () => {
    // 2 pages, B&W single-sided, 1 copy → 2 sides × 2.0 Tk = 4 Tk per print.
    const COST_PER_PRINT = 4;

    it('adds the platform fee once for a single print', async () => {
      await service.create(dto, user);

      const data = prisma.printOrder.create.mock.calls[0][0].data;
      expect(data.platformFee).toBe(PLATFORM_FEE);
      expect(
        payments.createPaymentSession.mock.calls[0][0].expectedAmount,
      ).toBe(COST_PER_PRINT + PLATFORM_FEE);
    });

    it('adds the platform fee once per order, not once per print', async () => {
      await service.create(
        {
          ...dto,
          prints: [
            { fileProcessId: 1, name: 'a' },
            { fileProcessId: 2, name: 'b' },
            { fileProcessId: 3, name: 'c' },
          ],
        } as any,
        user,
      );

      const data = prisma.printOrder.create.mock.calls[0][0].data;
      expect(data.platformFee).toBe(PLATFORM_FEE);
      expect(
        payments.createPaymentSession.mock.calls[0][0].expectedAmount,
      ).toBe(3 * COST_PER_PRINT + PLATFORM_FEE);
    });

    it('charges the sum of the persisted per-print costs, so the cross-check holds', async () => {
      // PaymentsService prices the order from the stored rows; if this sum were
      // taken from the unrounded costs the two would drift and #6's cross-check
      // would reject a legitimate session.
      await service.create(
        {
          ...dto,
          prints: [
            { fileProcessId: 1, name: 'a', copies: 3 },
            { fileProcessId: 2, name: 'b', printColor: 'COLOR' },
          ],
        } as any,
        user,
      );

      const data = prisma.printOrder.create.mock.calls[0][0].data;
      const persisted = data.prints.create.map((p: any) => p.cost);
      expect(persisted).toEqual([12, 6]);
      expect(persisted.every((c: number) => Number.isInteger(c))).toBe(true);
      expect(
        payments.createPaymentSession.mock.calls[0][0].expectedAmount,
      ).toBe(18 + PLATFORM_FEE);
    });

    it('refuses the whole order when one print has an unparseable page range', async () => {
      // This used to price at 0: an empty page selection returned 0 Tk while the
      // print row still carried `pageRange: 'abc'` for the shop to interpret.
      await expect(
        service.create(
          {
            ...dto,
            prints: [
              { fileProcessId: 1, name: 'a' },
              {
                fileProcessId: 1,
                name: 'b',
                printPages: 'CUSTOM',
                pageRange: 'abc',
              },
            ],
          } as any,
          user,
        ),
      ).rejects.toThrow(BadRequestException);

      expect(prisma.printOrder.create).not.toHaveBeenCalled();
      expect(payments.createPaymentSession).not.toHaveBeenCalled();
    });

    it('refuses a CUSTOM print with no page range at all', async () => {
      await expect(
        service.create(
          {
            ...dto,
            prints: [{ fileProcessId: 1, name: 'a', printPages: 'CUSTOM' }],
          } as any,
          user,
        ),
      ).rejects.toThrow(BadRequestException);

      expect(prisma.printOrder.create).not.toHaveBeenCalled();
    });

    it('never writes a print at 0 Tk', async () => {
      await service.create(
        {
          ...dto,
          prints: [
            {
              fileProcessId: 1,
              name: 'a',
              printPages: 'CUSTOM',
              pageRange: '1',
            },
          ],
        } as any,
        user,
      );

      const data = prisma.printOrder.create.mock.calls[0][0].data;
      for (const p of data.prints.create) {
        expect(p.cost).toBeGreaterThan(0);
      }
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

    it('404s a file that exists but belongs to somebody else', async () => {
      // The scoped read simply returns nothing for a foreign id.
      prisma.fileProcess.findMany.mockResolvedValue([]);

      await expect(service.create(dto, user)).rejects.toThrow(
        NotFoundException,
      );
      expect(prisma.printOrder.create).not.toHaveBeenCalled();
    });

    it('passes the session — not a caller-named id — to the payment service', async () => {
      await service.create(dto, guest);

      expect(payments.createPaymentSession.mock.calls[0][0]).toMatchObject({
        owner: guest,
        printOrderId: 42,
      });
      expect(payments.createPaymentSession.mock.calls[0][0]).not.toHaveProperty(
        'userId',
      );
    });

    it('refuses two prints of the same file with a 400, not a P2002 500', async () => {
      // `Print.fileProcessId` is `@unique` in the schema, so one upload backs at
      // most one print. Listing it twice used to reach the DB and come back as a
      // Prisma P2002 — a 500 on ordinary input.
      await expect(
        service.create(
          {
            ...dto,
            prints: [
              { fileProcessId: 1, name: 'a' },
              { fileProcessId: 1, name: 'b' },
            ],
          } as any,
          user,
        ),
      ).rejects.toThrow(BadRequestException);

      // Refused on the request shape alone — no file lookup, no order.
      expect(prisma.fileProcess.findMany).not.toHaveBeenCalled();
      expect(prisma.printOrder.create).not.toHaveBeenCalled();
    });
  });

  /**
   * Tier 5. Everything `create` must refuse *before* it prices anything or opens
   * a payment session. Each of these used to surface as a 500 out of the
   * transaction (a Prisma P2003/P2002 on attacker-chosen input) or, worse, as an
   * accepted order nobody could ever fulfil.
   */
  describe('create — printer preconditions', () => {
    it('404s an unknown printerId instead of failing on the FK', async () => {
      prisma.printer.findUnique.mockResolvedValue(null);

      await expect(service.create(dto, user)).rejects.toThrow(NotFoundException);

      // Refused before any of the expensive work: no file lookup, no order, no
      // payment session. The FK violation used to fire *after* pricing.
      expect(prisma.fileProcess.findMany).not.toHaveBeenCalled();
      expect(prisma.printOrder.create).not.toHaveBeenCalled();
      expect(payments.createPaymentSession).not.toHaveBeenCalled();
    });

    it('400s a printer with no connected operator', async () => {
      // `connectedUserId: null` is what "inactive" means in this schema: both
      // findPrinterOrders and updateStatuses key off it, so nobody could ever
      // see — let alone fulfil or cancel — an order sent here.
      prisma.printer.findUnique.mockResolvedValue({
        id: 5,
        connectedUserId: null,
      });

      await expect(service.create(dto, user)).rejects.toThrow(
        BadRequestException,
      );
      expect(prisma.printOrder.create).not.toHaveBeenCalled();
      expect(payments.createPaymentSession).not.toHaveBeenCalled();
    });

    it('looks the printer up unscoped — the catalogue is public', async () => {
      await service.create(dto, guest);

      expect(prisma.printer.findUnique.mock.calls[0][0].where).toEqual({
        id: 5,
      });
    });
  });

  describe('create — file preconditions', () => {
    it('400s a file that already backs a print in another order', async () => {
      // Same `@unique` as the within-batch check, across orders. Without this it
      // escaped the transaction as a P2002 500.
      prisma.print.findMany.mockResolvedValue([{ fileProcessId: 1 }]);

      await expect(service.create(dto, user)).rejects.toThrow(
        BadRequestException,
      );
      expect(prisma.printOrder.create).not.toHaveBeenCalled();
      expect(payments.createPaymentSession).not.toHaveBeenCalled();
    });

    it('names every missing id, and says nothing about whose they are', async () => {
      prisma.fileProcess.findMany.mockResolvedValue([{ ...fileProcess, id: 1 }]);

      await expect(
        service.create(
          {
            ...dto,
            prints: [
              { fileProcessId: 1, name: 'a' },
              { fileProcessId: 2, name: 'b' },
            ],
          } as any,
          user,
        ),
      ).rejects.toThrow(/not found: 2$/);
    });

    it('refuses the whole order when only one file is still processing', async () => {
      prisma.fileProcess.findMany.mockResolvedValue([
        { ...fileProcess, id: 1 },
        { ...fileProcess, id: 2, status: 'PROCESSING' },
      ]);

      await expect(
        service.create(
          {
            ...dto,
            prints: [
              { fileProcessId: 1, name: 'a' },
              { fileProcessId: 2, name: 'b' },
            ],
          } as any,
          user,
        ),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.printOrder.create).not.toHaveBeenCalled();
    });

    it.each(['FAILED', 'PROCESSING'])(
      'refuses a file in %s — its page count is not final, so neither is the price',
      async (status) => {
        prisma.fileProcess.findMany.mockResolvedValue([
          { ...fileProcess, status },
        ]);

        await expect(service.create(dto, user)).rejects.toThrow(
          BadRequestException,
        );
      },
    );
  });

  /**
   * The intended behaviour when the gateway is unreachable *after* the order row
   * exists, asserted explicitly because "leave it" and "roll it back" are both
   * defensible and the choice must not drift silently.
   */
  describe('create — payment session failure', () => {
    beforeEach(() => {
      payments.createPaymentSession.mockRejectedValue(new Error('gateway down'));
    });

    it('leaves the order row in place rather than compensating for it', async () => {
      await expect(service.create(dto, user)).rejects.toThrow(
        BadRequestException,
      );

      expect(prisma.printOrder.create).toHaveBeenCalledTimes(1);
      expect(prisma.printOrder.delete).not.toHaveBeenCalled();
      expect(prisma.printOrder.deleteMany).not.toHaveBeenCalled();
    });

    it('leaves it unfulfillable — AWAITING_PAYMENT, never promoted', async () => {
      // This is what makes leaving the row safe: it is invisible to every
      // printer path and cannot be walked forward (#5).
      await expect(service.create(dto, user)).rejects.toThrow(
        BadRequestException,
      );

      const data = prisma.printOrder.create.mock.calls[0][0].data;
      expect(data.status).toBe('AWAITING_PAYMENT');
      expect(prisma.printOrder.update).not.toHaveBeenCalled();
    });

    it('does not leak the gateway error to the caller', async () => {
      payments.createPaymentSession.mockRejectedValue(
        new Error('connect ECONNREFUSED 10.0.0.7:443'),
      );

      await expect(service.create(dto, user)).rejects.toThrow(
        'Failed to initiate payment session',
      );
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

    /**
     * The counterpart to GuestClaimService: a signed-in caller's presented
     * anonId is ignored, so a stolen guest cookie widens nothing. Claiming at
     * login is what makes prior guest orders visible — not this filter.
     */
    it('ignores a presented anonId once the caller is authenticated', async () => {
      await service.findMine({ userId: 7, anonId: 'someone-elses-anon-id' });

      expect(prisma.printOrder.findMany.mock.calls[0][0].where).toEqual({
        userId: 7,
      });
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
      await expect(service.findOne(1, guest)).rejects.toThrow(
        NotFoundException,
      );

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

    // ── Tier 5: transitions and batch atomicity ────────────────────────────────

    it('404s a user with no printer connected, before reading any order', async () => {
      prisma.printer.findUnique.mockResolvedValue(null);

      await expect(service.updateStatuses(7, updates)).rejects.toThrow(
        NotFoundException,
      );
      expect(prisma.printOrder.findMany).not.toHaveBeenCalled();
      expect(prisma.printOrder.update).not.toHaveBeenCalled();
    });

    it.each([
      ['SENT', 'RECEIVED'],
      ['SENT', 'PRINTED'],
      ['PRINTED', 'RECEIVED'],
    ])('refuses to move %s backwards to %s', async (current, target) => {
      // A shop walking SENT back to RECEIVED puts a fulfilled job back in its own
      // queue, and makes the status column something no downstream reader can
      // trust. The DTO enum permits the value; only this check permits the move.
      prisma.printOrder.findMany.mockResolvedValue([
        { id: 1, printerId: 5, status: current },
      ]);

      await expect(
        service.updateStatuses(7, {
          orderStatus: [{ id: 1, status: target as any }],
        }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.printOrder.update).not.toHaveBeenCalled();
    });

    it.each([
      ['RECEIVED', 'PRINTED'],
      ['RECEIVED', 'SENT'],
      ['PRINTED', 'SENT'],
    ])('allows %s → %s', async (current, target) => {
      prisma.printOrder.findMany.mockResolvedValue([
        { id: 1, printerId: 5, status: current },
      ]);

      await expect(
        service.updateStatuses(7, {
          orderStatus: [{ id: 1, status: target as any }],
        }),
      ).resolves.toMatchObject({ success: true });
    });

    it('allows a repeat of the current status so a retried batch is idempotent', async () => {
      prisma.printOrder.findMany.mockResolvedValue([
        { id: 1, printerId: 5, status: 'PRINTED' },
      ]);

      await expect(
        service.updateStatuses(7, {
          orderStatus: [{ id: 1, status: 'PRINTED' as any }],
        }),
      ).resolves.toMatchObject({ success: true });
    });

    it('is all-or-nothing when one order in the batch moves backwards', async () => {
      prisma.printOrder.findMany.mockResolvedValue([
        { id: 1, printerId: 5, status: 'RECEIVED' },
        { id: 2, printerId: 5, status: 'SENT' },
      ]);

      await expect(
        service.updateStatuses(7, {
          orderStatus: [
            { id: 1, status: 'PRINTED' as any },
            { id: 2, status: 'RECEIVED' as any },
          ],
        }),
      ).rejects.toThrow(BadRequestException);
      // Not even the legitimate half of the batch is applied.
      expect(prisma.printOrder.update).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('is all-or-nothing when one id in the batch does not exist', async () => {
      prisma.printOrder.findMany.mockResolvedValue([
        { id: 1, printerId: 5, status: 'RECEIVED' },
      ]);

      await expect(
        service.updateStatuses(7, {
          orderStatus: [
            { id: 1, status: 'PRINTED' as any },
            { id: 404, status: 'PRINTED' as any },
          ],
        }),
      ).rejects.toThrow(NotFoundException);
      expect(prisma.printOrder.update).not.toHaveBeenCalled();
    });

    it("is all-or-nothing when one id in the batch is another printer's", async () => {
      prisma.printOrder.findMany.mockResolvedValue([
        { id: 1, printerId: 5, status: 'RECEIVED' },
        { id: 2, printerId: 99, status: 'RECEIVED' },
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

    it('refuses a batch naming the same order twice rather than picking a winner', async () => {
      // Both updates run in one transaction in array order, so the surviving
      // status would be whichever happened to be last.
      await expect(
        service.updateStatuses(7, {
          orderStatus: [
            { id: 1, status: 'PRINTED' as any },
            { id: 1, status: 'SENT' as any },
          ],
        }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.printOrder.findMany).not.toHaveBeenCalled();
      expect(prisma.printOrder.update).not.toHaveBeenCalled();
    });

    it('applies a whole valid batch inside one transaction', async () => {
      prisma.printOrder.findMany.mockResolvedValue([
        { id: 1, printerId: 5, status: 'RECEIVED' },
        { id: 2, printerId: 5, status: 'PRINTED' },
      ]);

      await expect(
        service.updateStatuses(7, {
          orderStatus: [
            { id: 1, status: 'PRINTED' as any },
            { id: 2, status: 'SENT' as any },
          ],
        }),
      ).resolves.toEqual({ success: true, updatedCount: 2 });

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.printOrder.update).toHaveBeenCalledTimes(2);
    });
  });

  /**
   * The edge is the other half of Tier 5's "empty prints[]" case: the service is
   * never reached, because the DTO refuses the shape. Asserted against the real
   * validator rather than by inspecting decorator metadata — an empty array used
   * to create a real order priced at the platform fee alone, which
   * PaymentsService then refused, leaving an orphaned AWAITING_PAYMENT row behind
   * for every empty request.
   */
  describe('CreatePrintOrderDto validation', () => {
    const validate = async (body: unknown) => {
      const { validate: run } = await import('class-validator');
      const { plainToInstance } = await import('class-transformer');
      const errors = await run(
        plainToInstance(CreatePrintOrderDto, body as object),
      );
      return new Set(errors.map((e) => e.property));
    };

    const valid = {
      printerId: 5,
      name: 'order',
      prints: [{ fileProcessId: 1, name: 'doc' }],
    };

    it('accepts a minimal valid order', async () => {
      expect(await validate(valid)).toEqual(new Set());
    });

    it('rejects an empty prints array', async () => {
      expect(await validate({ ...valid, prints: [] })).toContain('prints');
    });

    it('rejects a missing prints array', async () => {
      expect(await validate({ printerId: 5, name: 'order' })).toContain(
        'prints',
      );
    });

    it('rejects more prints than one order may carry', async () => {
      const prints = Array.from({ length: MAX_PRINTS_PER_ORDER + 1 }, (_, i) => ({
        fileProcessId: i + 1,
        name: 'doc',
      }));

      expect(await validate({ ...valid, prints })).toContain('prints');
    });

    it('accepts exactly the maximum', async () => {
      const prints = Array.from({ length: MAX_PRINTS_PER_ORDER }, (_, i) => ({
        fileProcessId: i + 1,
        name: 'doc',
      }));

      expect(await validate({ ...valid, prints })).toEqual(new Set());
    });

    it.each([
      ['a non-integer printerId', { printerId: 1.5 }],
      ['a zero printerId', { printerId: 0 }],
      ['a string printerId', { printerId: '5' }],
    ])('rejects %s', async (_label, over) => {
      expect(await validate({ ...valid, ...over })).toContain('printerId');
    });

    it.each([
      ['a zero fileProcessId', { fileProcessId: 0 }],
      ['a negative copies', { copies: -1 }],
      ['a fractional copies', { copies: 1.5 }],
      ['pagesPerSlide 0 — the non-terminating loop', { pagesPerSlide: 0 }],
      ['pagesPerSlide above the cap', { pagesPerSlide: 17 }],
      ['an unknown printColor', { printColor: 'color' }],
      ['an unknown sides value', { sides: 'TRIPLE_SIDED' }],
      ['an unknown printPages value', { printPages: 'SOME' }],
    ])('rejects %s on a nested print', async (_label, over) => {
      expect(
        await validate({ ...valid, prints: [{ ...valid.prints[0], ...over }] }),
      ).toContain('prints');
    });

    it('accepts pagesPerSlide at both ends of its range', async () => {
      for (const pagesPerSlide of [1, MAX_PAGES_PER_SLIDE]) {
        expect(
          await validate({
            ...valid,
            prints: [{ ...valid.prints[0], pagesPerSlide }],
          }),
        ).toEqual(new Set());
      }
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

  /**
   * Live telemetry from the machine doing the printing. The thing worth
   * asserting is what it does *not* do: it must not become a second writer of
   * `PrintOrder.status`, and it must not be reportable across tenants.
   */
  describe('reportProgress', () => {
    const progress = {
      device_id: 'machine-a',
      status: 'PRINTING',
      chunks_done: 3,
      chunks_total: 10,
      sheets_done: 27,
    } as any;

    beforeEach(() => {
      prisma.printOrder.findFirst.mockResolvedValue({ id: 42 });
    });

    it('scopes the order to the printer the device belongs to', async () => {
      await service.reportProgress(9, 42, progress);

      expect(prisma.printOrder.findFirst).toHaveBeenCalledWith({
        where: { id: 42, printerId: 5 },
        select: { id: true },
      });
    });

    it("404s for another printer's order, and writes nothing", async () => {
      // 404 rather than 403: a 403 would confirm the order exists, which turns
      // this into an enumeration oracle over every shop's queue.
      prisma.printOrder.findFirst.mockResolvedValue(null);

      await expect(service.reportProgress(9, 999, progress)).rejects.toThrow(
        NotFoundException,
      );
      expect(prisma.printOrderProgress.upsert).not.toHaveBeenCalled();
    });

    it('never writes PrintOrder.status', async () => {
      // That column is the payment/fulfilment lifecycle and is forward-only.
      // A machine's opinion about a job in flight is not part of it.
      await service.reportProgress(9, 42, progress);

      expect(prisma.printOrder.update).not.toHaveBeenCalled();
    });

    it('records the counters against the reporting device', async () => {
      await service.reportProgress(9, 42, progress);

      expect(prisma.printOrderProgress.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { printOrderId: 42 },
          update: expect.objectContaining({
            deviceRowId: 3,
            state: 'PRINTING',
            chunksDone: 3,
            chunksTotal: 10,
            sheetsDone: 27,
          }),
        }),
      );
    });

    it('upserts, so a second report replaces the first rather than erroring', async () => {
      await service.reportProgress(9, 42, progress);
      await service.reportProgress(9, 42, { ...progress, chunks_done: 4 });

      const calls = prisma.printOrderProgress.upsert.mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls[1][0].update.chunksDone).toBe(4);
    });

    it('clears the attention reason when the printer recovers', async () => {
      // Recovery is reported as the *absence* of a reason. Preserving the old
      // value would leave every recovered printer looking jammed forever.
      await service.reportProgress(9, 42, {
        ...progress,
        attention_reason: 'OUT_OF_PAPER',
      });
      await service.reportProgress(9, 42, progress);

      const calls = prisma.printOrderProgress.upsert.mock.calls;
      expect(calls[0][0].update.attentionReason).toBe('OUT_OF_PAPER');
      expect(calls[1][0].update.attentionReason).toBeNull();
    });

    it('defaults missing counters to zero rather than undefined', async () => {
      await service.reportProgress(9, 42, {
        device_id: 'machine-a',
        status: 'DOWNLOADING',
      } as any);

      expect(prisma.printOrderProgress.upsert.mock.calls[0][0].update).toEqual(
        expect.objectContaining({
          chunksDone: 0,
          chunksTotal: 0,
          sheetsDone: 0,
        }),
      );
    });

    it('resolves the device through the identity service, not the body alone', async () => {
      await service.reportProgress(9, 42, progress);

      expect(deviceIdentity.resolve).toHaveBeenCalledWith(9, 'machine-a');
    });
  });
});

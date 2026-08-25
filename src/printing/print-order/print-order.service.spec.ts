import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { getMetadataStorage } from 'class-validator';
import { PrintOrderService } from './print-order.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { PaymentsService } from 'src/payments/payments.service';
import { DeviceIdentityService } from 'src/devices/device-identity.service';
import { PricingService } from 'src/printing/pricing/pricing.service';
import { CacheService } from 'src/lib/cache/cache.service';
import { fakeCacheService } from 'src/test/cache-test-double';
import { ResolvedRateCard } from 'src/lib/cost';
import { PrintOrderStatus } from './dto/update-order-status.dto';
import {
  CreatePrintOrderDto,
  MAX_PRINTS_PER_ORDER,
} from './dto/create-print-order.dto';
import { MAX_PAGES_PER_SLIDE } from 'src/lib/cost';

/**
 * The rates these tests price against. Reproduces the card seeded by
 * prisma/seed.ts — which is itself the constant that used to live in
 * src/lib/cost.ts — so the expected totals below still mean what they meant
 * when the card was compiled in.
 */
const RATE_CARD: ResolvedRateCard = {
  id: 1,
  platformFee: 1,
  tier0MaxPct: 10,
  tier1MaxPct: 50,
  rates: {
    B_W_SINGLE_SIDED: [2.0, 2.0, 2.0],
    B_W_DOUBLE_SIDED: [2.0, 2.0, 2.0],
    COLOR_SINGLE_SIDED: [3.0, 3.0, 3.0],
    COLOR_DOUBLE_SIDED: [3.0, 3.0, 3.0],
  },
};

/**
 * Guards docs/hardening-plan.md #5 (payment gating) and #7 (ownership from the
 * session, never the request body). The assertions below are about the exact
 * `data`/`where` Prisma is handed: that is where both controls live.
 */
describe('PrintOrderService (payment gating)', () => {
  let service: PrintOrderService;
  let prisma: any;
  let payments: { createPaymentSession: jest.Mock };
  let deviceIdentity: {
    resolve: jest.Mock;
    resolvePrinterId: jest.Mock;
    resolvePrinterIdentity: jest.Mock;
  };
  let cache: ReturnType<typeof fakeCacheService>;
  let pricing: { getActiveCard: jest.Mock; getCardById: jest.Mock };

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
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        update: jest.fn().mockResolvedValue({}),
        // #9: the status writes are now guarded `updateMany`s, and a zero count
        // is what refuses a batch whose rows moved underneath it.
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        delete: jest.fn().mockResolvedValue({}),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        // Paper already committed by this printer's paid-but-unprinted orders.
        // Nothing owed by default, so the placement check sees the whole tray.
        aggregate: jest.fn().mockResolvedValue({
          _sum: { plainSheetsRequired: null, bannerSheetsRequired: null },
        }),
      },
      print: { findMany: jest.fn().mockResolvedValue([]) },
      printOrderProgress: { upsert: jest.fn().mockResolvedValue({}) },
      printer: {
        // Loaded with far more paper than any fixture order needs, so the
        // stock check is not what these cases are about. The paper rules have
        // their own describe block below.
        findUnique: jest.fn().mockResolvedValue({
          id: 5,
          connectedUserId: 9,
          state: 'ONLINE',
          storedPlainPages: 10000,
          storedPlainPagesC1: 10000,
          storedPlainPagesC2: 0,
          minPlainPageThreshold: 30,
          storedBannerPages: 10000,
          minBannerPageThreshold: 0,
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      // #10: the gateway session now carries the signed-in caller's real name
      // and email instead of a hardcoded fake customer.
      user: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ email: 'real@example.com', fullName: 'Real Name' }),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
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
      resolvePrinterIdentity: jest
        .fn()
        .mockResolvedValue({ id: 5, connectedUserId: 1, state: 'ONLINE' }),
    };

    cache = fakeCacheService();

    // Prices come from the database now. A fresh object per test so a case that
    // mutates the card cannot leak into the next one.
    pricing = {
      getActiveCard: jest.fn().mockResolvedValue({
        ...RATE_CARD,
        rates: { ...RATE_CARD.rates },
      }),
      // The card an existing order was priced by — see findOneForAdmin. Null by
      // default so a test that means to exercise it has to say so.
      getCardById: jest.fn().mockResolvedValue(null),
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
        {
          provide: DeviceIdentityService,
          useValue: deviceIdentity,
        },
        { provide: PricingService, useValue: pricing },
        { provide: CacheService, useValue: cache },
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

      // 503, not 400 (#10): the caller's request was fine, aamarPay was not.
      // A 400 told them to fix something they had not got wrong.
      await expect(service.create(dto, user)).rejects.toThrow(
        ServiceUnavailableException,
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
      expect(data.platformFee).toBe(RATE_CARD.platformFee);
      expect(
        payments.createPaymentSession.mock.calls[0][0].expectedAmount,
      ).toBe(COST_PER_PRINT + RATE_CARD.platformFee);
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
      expect(data.platformFee).toBe(RATE_CARD.platformFee);
      expect(
        payments.createPaymentSession.mock.calls[0][0].expectedAmount,
      ).toBe(3 * COST_PER_PRINT + RATE_CARD.platformFee);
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
      ).toBe(18 + RATE_CARD.platformFee);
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

    it('records which rate card priced the order', async () => {
      // Without this the only record of a price change is the totals
      // themselves, and "why was this order 40 Tk" stops being answerable the
      // moment someone activates a new card.
      await service.create(dto, user);

      const data = prisma.printOrder.create.mock.calls[0][0].data;
      expect(data.rateCardId).toBe(RATE_CARD.id);
    });

    it('prices the whole order from one card, read once', async () => {
      // Reading per line item would let a card activated mid-request price
      // half an order at the old rates — and the single `rateCardId` stamped on
      // the row would then explain neither half.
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

      expect(pricing.getActiveCard).toHaveBeenCalledTimes(1);
    });

    it('charges the rates on the active card, not a compiled-in default', async () => {
      pricing.getActiveCard.mockResolvedValue({
        ...RATE_CARD,
        id: 77,
        platformFee: 5,
        rates: { ...RATE_CARD.rates, B_W_SINGLE_SIDED: [10, 10, 10] },
      });

      await service.create(dto, user);

      const data = prisma.printOrder.create.mock.calls[0][0].data;
      // 2 pages x 10 Tk = 20 Tk, plus the card's own 5 Tk fee.
      expect(data.prints.create[0].cost).toBe(20);
      expect(data.platformFee).toBe(5);
      expect(data.rateCardId).toBe(77);
      expect(
        payments.createPaymentSession.mock.calls[0][0].expectedAmount,
      ).toBe(25);
    });

    it('takes no order at all when pricing is unavailable', async () => {
      // The alternative — falling back to some built-in card — is how an order
      // gets charged at prices nobody chose. Refusing is recoverable.
      pricing.getActiveCard.mockRejectedValue(
        new ServiceUnavailableException('Pricing is not configured'),
      );

      await expect(service.create(dto, user)).rejects.toThrow(
        ServiceUnavailableException,
      );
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
      // `state: 'ONLINE'` matters here: without it this would trip the printer-
      // state check instead and pass for the wrong reason.
      prisma.printer.findUnique.mockResolvedValue({
        id: 5,
        connectedUserId: null,
        state: 'ONLINE',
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

  /**
   * The operator's own switch — an explicit "this machine is closed", as opposed
   * to `connectedUserId: null`, which only ever meant "no account is linked".
   *
   * `DRAINING` closes the door and lets the queue empty; `OFFLINE` also
   * withholds the queue from the machine. Neither may take a customer's money.
   */
  describe('create — printer state', () => {
    const inState = (state: string) =>
      prisma.printer.findUnique.mockResolvedValue({
        id: 5,
        connectedUserId: 9,
        state,
        storedPlainPages: 10000,
        storedPlainPagesC1: 10000,
        storedPlainPagesC2: 0,
        minPlainPageThreshold: 30,
        storedBannerPages: 10000,
        minBannerPageThreshold: 0,
      });

    it.each(['DRAINING', 'OFFLINE'])(
      'refuses a new order when the printer is %s',
      async (state) => {
        inState(state);

        await expect(service.create(dto, user)).rejects.toThrow(
          BadRequestException,
        );

        // Above all: no payment session. A closed shop must never take money.
        expect(prisma.printOrder.create).not.toHaveBeenCalled();
        expect(payments.createPaymentSession).not.toHaveBeenCalled();
      },
    );

    it('accepts orders when ONLINE', async () => {
      inState('ONLINE');

      await expect(service.create(dto, user)).resolves.toBeDefined();
    });

    it('distinguishes a shop that has closed from one that is out of service', async () => {
      // The two states mean different things to a customer — "try later" vs.
      // "try somewhere else" — and a single generic message would collapse them.
      inState('DRAINING');
      await expect(service.create(dto, user)).rejects.toThrow(/try again later/);

      inState('OFFLINE');
      await expect(service.create(dto, user)).rejects.toThrow(/out of service/);
    });

    it('reports the state, not the paper, when the printer is both off and empty', async () => {
      // Both are true; only one is the reason. Refilling a DRAINING printer
      // would not make the order go through, so saying "out of paper" would
      // send the shop to fix the wrong thing.
      prisma.printer.findUnique.mockResolvedValue({
        id: 5,
        connectedUserId: 9,
        state: 'DRAINING',
        storedPlainPages: 0,
        storedPlainPagesC1: 0,
        storedPlainPagesC2: 0,
        minPlainPageThreshold: 30,
        storedBannerPages: 0,
        minBannerPageThreshold: 0,
      });

      await expect(service.create(dto, user)).rejects.toThrow(
        /not accepting new orders/,
      );
    });

    it('refuses before doing any of the expensive work', async () => {
      inState('OFFLINE');

      await expect(service.create(dto, user)).rejects.toThrow(
        BadRequestException,
      );

      // The state check sits directly after the printer lookup, so none of the
      // file, pricing or paper work should have run.
      expect(prisma.fileProcess.findMany).not.toHaveBeenCalled();
      expect(pricing.getActiveCard).not.toHaveBeenCalled();
      expect(prisma.printOrder.aggregate).not.toHaveBeenCalled();
    });
  });

  /**
   * Paper stock. The fixture file is 2 pages, so the default order needs 2
   * plain sheets, plus 1 blue banner sheet drawn from the separate banner pool.
   *
   * Accepting an order a printer cannot finish takes the customer's money for a
   * job that will stall at OUT_OF_PAPER, so the check has to run before the
   * order row exists — not before the payment session, which is too late.
   */
  describe('create — paper stock', () => {
    /**
     * Load the plain-page tray with exactly `storedPlainPages`, reserve
     * `minPlainPageThreshold`. Banner pool is left abundant (10000 / 0) so
     * these cases exercise only the plain pool — banner-pool behaviour has its
     * own describe block below.
     */
    const withTray = (storedPlainPages: number, minPlainPageThreshold = 30) =>
      prisma.printer.findUnique.mockResolvedValue({
        id: 5,
        connectedUserId: 9,
        state: 'ONLINE',
        storedPlainPages,
        // All of it in cassette 1, the tray the client prefers. The sum of the
        // two cassettes is what the placement check reads, so every worked
        // example below keeps the arithmetic it was written for.
        storedPlainPagesC1: storedPlainPages,
        storedPlainPagesC2: 0,
        minPlainPageThreshold,
        storedBannerPages: 10000,
        minBannerPageThreshold: 0,
      });

    it('freezes the plain and banner sheet counts separately', async () => {
      await service.create(dto, user);

      const { data } = prisma.printOrder.create.mock.calls[0][0];
      expect(data.plainSheetsRequired).toBe(2);
      expect(data.bannerSheetsRequired).toBe(1);
    });

    it('accepts an order that lands exactly on the reserve', async () => {
      // The worked example: 34 loaded, 4 plain sheets needed (2-page file,
      // 2 copies), floor of 30. 34 - 4 = 30, and the floor is inclusive — a
      // shop that says "never below 30" means 30 is acceptable.
      withTray(34);
      const fourSheets = {
        ...dto,
        prints: [{ fileProcessId: 1, name: 'doc', copies: 2 }],
      };

      await expect(service.create(fourSheets, user)).resolves.toBeDefined();
      expect(
        prisma.printOrder.create.mock.calls[0][0].data.plainSheetsRequired,
      ).toBe(4);
    });

    it('refuses an order that would break the reserve', async () => {
      // Same 5-sheet order against 33: 33 - 5 = 28, below the floor of 30.
      withTray(33);

      await expect(
        service.create(
          { ...dto, prints: [{ fileProcessId: 1, name: 'doc', copies: 2 }] },
          user,
        ),
      ).rejects.toThrow(BadRequestException);

      // Refused outright: no order row, and above all no payment session. An
      // order that cannot be printed must never reach the gateway.
      expect(prisma.printOrder.create).not.toHaveBeenCalled();
      expect(payments.createPaymentSession).not.toHaveBeenCalled();
    });

    it('counts sheets, not printed sides, for a duplex job', async () => {
      // 2 pages duplex is one plain sheet; the banner is unaffected.
      await service.create(
        { ...dto, prints: [{ fileProcessId: 1, name: 'doc', sides: 'DOUBLE_SIDED' }] },
        user,
      );

      const { data } = prisma.printOrder.create.mock.calls[0][0];
      expect(data.plainSheetsRequired).toBe(1);
      expect(data.bannerSheetsRequired).toBe(1);
    });

    it('subtracts paper already owed by orders that have not printed yet', async () => {
      // The tray holds 40 but 9 plain sheets are spoken for by paid, unprinted
      // jobs. 40 - 9 = 31 available, minus this order's 2 = 29, under the floor
      // of 30. Without the committed-orders term this would be accepted and the
      // queue would run the shop dry.
      withTray(40);
      prisma.printOrder.aggregate.mockResolvedValue({
        _sum: { plainSheetsRequired: 9, bannerSheetsRequired: 0 },
      });

      await expect(service.create(dto, user)).rejects.toThrow(
        BadRequestException,
      );

      const { where } = prisma.printOrder.aggregate.mock.calls[0][0];
      expect(where.printerId).toBe(5);
      expect(where.paperDeductedAt).toBeNull();
      // AWAITING_PAYMENT is deliberately absent: an abandoned checkout must not
      // hold a shop's paper hostage.
      expect(where.status.in).not.toContain('AWAITING_PAYMENT');
    });

    it('treats an empty tray as empty rather than as unknown', async () => {
      // A printer nobody has entered stock for sits at 0 and takes no orders.
      withTray(0, 0);

      await expect(service.create(dto, user)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('says how many sheets are needed and how many are spare', async () => {
      // 31 - 30 leaves 1 spare against the 2 this order needs.
      withTray(31);

      await expect(service.create(dto, user)).rejects.toThrow(
        /needs 2 sheets, 1 available/,
      );
    });

    it('never reports a negative spare figure to the customer', async () => {
      // The tray is already below its own reserve. That is a fact about the
      // printer, not about this order, and "-25 available" is nonsense.
      withTray(5);

      await expect(service.create(dto, user)).rejects.toThrow(/0 available/);
    });
  });

  /**
   * The blue banner pool. Independent of the plain-page pool above: every
   * order draws exactly one banner sheet regardless of how many plain pages it
   * prints, so it has its own stock, its own reserve, and its own refusal.
   */
  describe('create — banner paper stock', () => {
    /**
     * Load the banner pool with exactly `storedBannerPages`, reserve
     * `minBannerPageThreshold`. Plain pool is left abundant (10000 / 30) so
     * these cases exercise only the banner pool.
     */
    const withBannerTray = (
      storedBannerPages: number,
      minBannerPageThreshold = 0,
    ) =>
      prisma.printer.findUnique.mockResolvedValue({
        id: 5,
        connectedUserId: 9,
        state: 'ONLINE',
        storedPlainPages: 10000,
        storedPlainPagesC1: 10000,
        storedPlainPagesC2: 0,
        minPlainPageThreshold: 30,
        storedBannerPages,
        minBannerPageThreshold,
      });

    it('refuses an order when the banner pool is empty', async () => {
      withBannerTray(0);

      await expect(service.create(dto, user)).rejects.toThrow(
        /blue banner paper/,
      );
      expect(prisma.printOrder.create).not.toHaveBeenCalled();
      expect(payments.createPaymentSession).not.toHaveBeenCalled();
    });

    it('accepts an order that lands exactly on the banner reserve', async () => {
      // 5 loaded, reserve 4: 5 - 1 = 4, and the floor is inclusive.
      withBannerTray(5, 4);

      await expect(service.create(dto, user)).resolves.toBeDefined();
    });

    it('refuses an order that would break the banner reserve', async () => {
      // 4 loaded, reserve 4: 4 - 1 = 3, below the floor.
      withBannerTray(4, 4);

      await expect(service.create(dto, user)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('subtracts banner sheets already owed by orders that have not printed yet', async () => {
      // 5 loaded, 4 already committed by paid-but-unprinted orders: 5 - 4 = 1
      // available, exactly enough for this order's 1 banner sheet.
      withBannerTray(5);
      prisma.printOrder.aggregate.mockResolvedValue({
        _sum: { plainSheetsRequired: 0, bannerSheetsRequired: 5 },
      });

      await expect(service.create(dto, user)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('checks the plain pool before the banner pool', async () => {
      // Both pools are short. The plain-pool message should win, since that
      // check runs first — same ordering as the state-vs-paper case above.
      prisma.printer.findUnique.mockResolvedValue({
        id: 5,
        connectedUserId: 9,
        state: 'ONLINE',
        storedPlainPages: 0,
        storedPlainPagesC1: 0,
        storedPlainPagesC2: 0,
        minPlainPageThreshold: 30,
        storedBannerPages: 0,
        minBannerPageThreshold: 0,
      });

      await expect(service.create(dto, user)).rejects.toThrow(
        /plain paper/,
      );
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
        ServiceUnavailableException,
      );

      expect(prisma.printOrder.create).toHaveBeenCalledTimes(1);
      expect(prisma.printOrder.delete).not.toHaveBeenCalled();
      expect(prisma.printOrder.deleteMany).not.toHaveBeenCalled();
    });

    it('leaves it unfulfillable — AWAITING_PAYMENT, never promoted', async () => {
      // This is what makes leaving the row safe: it is invisible to every
      // printer path and cannot be walked forward (#5).
      await expect(service.create(dto, user)).rejects.toThrow(
        ServiceUnavailableException,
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
        'The payment gateway is not reachable right now',
      );
    });
  });

  /**
   * #4. An abandoned checkout used to lock its files forever: `Print` is unique
   * per `fileProcessId`, the order row survives a failed payment on purpose, and
   * nothing could remove either.
   */
  describe('cancel', () => {
    const unpaid = {
      id: 11,
      status: 'AWAITING_PAYMENT',
      prints: [{ fileProcessId: 1 }, { fileProcessId: 2 }],
      payments: [],
    };

    it('deletes the order and names the files it released', async () => {
      prisma.printOrder.findFirst.mockResolvedValue(unpaid);

      await expect(service.cancel(11, user)).resolves.toEqual({
        success: true,
        releasedFileProcessIds: [1, 2],
      });
      expect(prisma.printOrder.delete).toHaveBeenCalledWith({
        where: { id: 11 },
      });
    });

    it('is owner-scoped, and 404s a foreign order rather than 403', async () => {
      prisma.printOrder.findFirst.mockResolvedValue(null);

      await expect(service.cancel(11, user)).rejects.toThrow(NotFoundException);
      expect(prisma.printOrder.delete).not.toHaveBeenCalled();

      // The shop may fulfil an order; it may never delete one. So this reaches
      // for ownerFilter, not visibleFilter.
      expect(prisma.printOrder.findFirst.mock.calls[0][0].where).toMatchObject({
        id: 11,
        userId: 7,
      });
    });

    it('refuses an order that has already been paid for', async () => {
      prisma.printOrder.findFirst.mockResolvedValue({
        ...unpaid,
        status: 'RECEIVED',
      });

      await expect(service.cancel(11, user)).rejects.toThrow(
        BadRequestException,
      );
      expect(prisma.printOrder.delete).not.toHaveBeenCalled();
    });

    it('refuses one whose payment succeeded even if the status lagged', async () => {
      // Belt and braces: #3's repair window is exactly when a SUCCESS payment
      // can coexist with an AWAITING_PAYMENT order, and that money is owed.
      prisma.printOrder.findFirst.mockResolvedValue({
        ...unpaid,
        payments: [{ status: 'SUCCESS', createdAt: new Date() }],
      });

      await expect(service.cancel(11, user)).rejects.toThrow(
        BadRequestException,
      );
      expect(prisma.printOrder.delete).not.toHaveBeenCalled();
    });

    it('refuses while a checkout is still open at the gateway', async () => {
      // `PaymentTransaction.printOrder` is SetNull, so deleting under a live
      // session leaves a transaction that can still settle SUCCESS with nothing
      // to promote — money taken for an order that no longer exists.
      prisma.printOrder.findFirst.mockResolvedValue({
        ...unpaid,
        payments: [{ status: 'PENDING', createdAt: new Date() }],
      });

      await expect(service.cancel(11, user)).rejects.toThrow(
        BadRequestException,
      );
      expect(prisma.printOrder.delete).not.toHaveBeenCalled();
    });

    it('allows it once that session is past the abandonment deadline', async () => {
      prisma.printOrder.findFirst.mockResolvedValue({
        ...unpaid,
        payments: [
          {
            status: 'PENDING',
            createdAt: new Date(Date.now() - 46 * 60 * 1000),
          },
        ],
      });

      await expect(service.cancel(11, user)).resolves.toMatchObject({
        success: true,
      });
    });

    it('serialises against a concurrent payment init', async () => {
      prisma.printOrder.findFirst.mockResolvedValue(unpaid);

      await service.cancel(11, user);

      // The same row lock createPaymentSession takes, so a cancel and an init
      // for one order cannot interleave.
      expect(prisma.$queryRaw).toHaveBeenCalled();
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

  /**
   * The admin breakdown. Its job is to be *answerable* about a charge, so the
   * cases here are: it reaches the coverage data at all, it prices against the
   * card the order recorded rather than today's, it never widens the file join
   * to an object key, and it survives inputs it can no longer re-derive instead
   * of 500ing on a read-only screen.
   */
  describe('findOneForAdmin', () => {
    /** Distinct per-tier rates, unlike RATE_CARD — otherwise tiering proves nothing. */
    const TIERED_CARD: ResolvedRateCard = {
      ...RATE_CARD,
      id: 4,
      rates: {
        ...RATE_CARD.rates,
        B_W_SINGLE_SIDED: [1.0, 2.0, 3.0],
      },
    };

    // 5%, 20%, 60% against cutoffs 10/50 → tiers 0, 1, 2 → 1 + 2 + 3 = 6/copy.
    const orderRow = {
      id: 42,
      userId: 7,
      anonId: null,
      printerId: 5,
      name: 'order',
      status: 'RECEIVED',
      platformFee: 1,
      rateCardId: 4,
      plainSheetsRequired: 6,
      bannerSheetsRequired: 1,
      paperDeductedAt: null,
      createdAt: new Date(),
      prints: [
        {
          id: 1,
          printOrderId: 42,
          fileProcessId: 11,
          name: 'doc',
          copies: 2,
          sides: 'SINGLE_SIDED',
          printColor: 'B_W',
          printPages: 'ALL',
          pageRange: null,
          pagesPerSlide: 1,
          cost: 12,
          fileProcess: {
            id: 11,
            jobId: 'job-11',
            fileName: 'doc.pdf',
            status: 'DONE',
            totalPages: 3,
            inkCoveragePct: [0.05, 0.2, 0.6],
          },
        },
      ],
      payments: [],
      progress: null,
      printer: { id: 5, name: 'P1', state: 'ONLINE' },
      user: { id: 7, email: 'real@example.com', fullName: 'Real Name' },
    };

    beforeEach(() => {
      prisma.printOrder.findUnique.mockResolvedValue(orderRow);
      pricing.getCardById.mockResolvedValue({
        ...TIERED_CARD,
        rates: { ...TIERED_CARD.rates },
      });
    });

    it('404s on an order that does not exist', async () => {
      prisma.printOrder.findUnique.mockResolvedValue(null);

      await expect(service.findOneForAdmin(999)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('prices each side from its own page coverage', async () => {
      const result = await service.findOneForAdmin(42);
      const breakdown = result.prints[0].breakdown!;

      expect(breakdown.pageCoveragePct).toEqual([5, 20, 60]);
      expect(breakdown.sides.map((s) => s.tier)).toEqual([0, 1, 2]);
      expect(breakdown.sides.map((s) => s.rate)).toEqual([1, 2, 3]);
      expect(breakdown.sides.map((s) => s.pages)).toEqual([[1], [2], [3]]);
      expect(breakdown.costPerCopy).toBe(6);
      expect(breakdown.total).toBe(12);
    });

    it('prices against the card the ORDER recorded, not the active one', async () => {
      await service.findOneForAdmin(42);

      expect(pricing.getCardById).toHaveBeenCalledWith(4);
      expect(pricing.getActiveCard).not.toHaveBeenCalled();
    });

    it('returns the stored cost as the price and the recomputation beside it', async () => {
      const result = await service.findOneForAdmin(42);

      expect(result.prints[0].cost).toBe(12);
      expect(result.prints[0].recomputedCost).toBe(12);
      expect(result.prints[0].matchesStoredCost).toBe(true);
      expect(result.totals).toMatchObject({
        printsCost: 12,
        platformFee: 1,
        total: 13,
      });
    });

    it('flags a stored cost that no longer follows from the inputs', async () => {
      prisma.printOrder.findUnique.mockResolvedValue({
        ...orderRow,
        prints: [{ ...orderRow.prints[0], cost: 99 }],
      });

      const result = await service.findOneForAdmin(42);

      expect(result.prints[0].cost).toBe(99);
      expect(result.prints[0].recomputedCost).toBe(12);
      expect(result.prints[0].matchesStoredCost).toBe(false);
      // The charge stands; the recomputation is an explanation, not a price.
      expect(result.totals.printsCost).toBe(99);
      expect(result.totals.matchesStored).toBe(false);
    });

    it('never selects an R2 object key on the nested fileProcess', async () => {
      await service.findOneForAdmin(42);

      const select =
        prisma.printOrder.findUnique.mock.calls[0][0].include.prints.include
          .fileProcess.select;

      expect(select).not.toHaveProperty('fileKey');
      expect(select).not.toHaveProperty('fileUrl');
      expect(select).not.toHaveProperty('printableKey');
      expect(select.inkCoveragePct).toBe(true);
    });

    it('explains itself instead of throwing when the order has no rate card', async () => {
      prisma.printOrder.findUnique.mockResolvedValue({
        ...orderRow,
        rateCardId: null,
      });

      const result = await service.findOneForAdmin(42);

      expect(pricing.getCardById).not.toHaveBeenCalled();
      expect(result.prints[0].breakdown).toBeNull();
      expect(result.prints[0].breakdownUnavailableReason).toContain(
        'no rate card',
      );
      // Still renders the order and the money that actually changed hands.
      expect(result.totals.total).toBe(13);
      expect(result.totals.recomputedTotal).toBeNull();
    });

    it('reports an unpriceable line item rather than 500ing', async () => {
      prisma.printOrder.findUnique.mockResolvedValue({
        ...orderRow,
        prints: [
          {
            ...orderRow.prints[0],
            printPages: 'CUSTOM',
            pageRange: '900-999',
          },
        ],
      });

      const result = await service.findOneForAdmin(42);

      expect(result.prints[0].breakdown).toBeNull();
      expect(result.prints[0].breakdownUnavailableReason).toContain(
        'Cannot be re-derived',
      );
      expect(result.prints[0].matchesStoredCost).toBeNull();
    });
  });

  describe('findPrinterOrders — printer state', () => {
    // State now arrives with the cached printer identity rather than from a
    // findUnique here. `storedPlainPages`/`storedBannerPages` are deliberately
    // not part of that shape — they move mid-print and must never be served
    // from cache.
    const inState = (state: string) =>
      deviceIdentity.resolvePrinterIdentity.mockResolvedValue({
        id: 5,
        connectedUserId: 9,
        state,
      });

    it('withholds the queue from an OFFLINE machine', async () => {
      inState('OFFLINE');

      await expect(service.findPrinterOrders(7)).resolves.toEqual({
        data: [],
        meta: { total: 0, page: 1, limit: 10, totalPages: 0 },
      });

      // An empty page, not a 403 — the client polls this on a loop and a printer
      // being out of service is a normal thing to poll during. It should also
      // not have gone looking for orders at all.
      expect(prisma.printOrder.findMany).not.toHaveBeenCalled();
    });

    it('still sends the paid queue to a DRAINING machine', async () => {
      // This is the whole difference between the two states: DRAINING closes the
      // door but finishes the work people have already paid for.
      inState('DRAINING');

      await service.findPrinterOrders(7);

      expect(prisma.printOrder.findMany.mock.calls[0][0].where).toEqual({
        printerId: 5,
        status: 'RECEIVED',
        payments: { some: { status: 'SUCCESS' } },
      });
    });
  });

  describe('findPrinterOrders', () => {
    it('sends only paid orders that still need printing', async () => {
      await service.findPrinterOrders(7);

      expect(prisma.printOrder.findMany.mock.calls[0][0].where).toEqual({
        printerId: 5,
        status: 'RECEIVED',
        payments: { some: { status: 'SUCCESS' } },
      });
    });

    /**
     * The shop polls this every ~10 seconds, so the cost of it and the risk of
     * it are both concentrated here.
     *
     * The hazard the invalidation exists for is a reprint: mark a job PRINTED,
     * poll again, and if the stale page still lists it the shop runs it a
     * second time — real paper, real money. So the version bump at each writer
     * is the correctness mechanism and the TTL is only a backstop.
     */
    describe('queue caching', () => {
      it('reads the page through the per-printer cache scope', async () => {
        await service.findPrinterOrders(7);

        expect(cache.wrap).toHaveBeenCalledWith(
          { ns: 'queue', scope: 5, id: 'p1:l10' },
          10,
          expect.any(Function),
        );
      });

      it('keys on the clamped page and limit, never the raw input', async () => {
        // Unbounded keys against a `noeviction` Redis is a denial of service on
        // the job queue, not just a wasteful cache — so the clamp is the bound.
        await service.findPrinterOrders(7, 0, 9999);

        expect(cache.wrap).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'p1:l100' }),
          10,
          expect.any(Function),
        );
      });

      it('does not cache the empty page it gives an OFFLINE machine', async () => {
        // `state` lives in the `printer` namespace, so coming back online
        // bumps that and not `queue`. A cached empty page would outlive the
        // machine's return by a full TTL.
        deviceIdentity.resolvePrinterIdentity.mockResolvedValue({
          id: 5,
          connectedUserId: 9,
          state: 'OFFLINE',
        });

        await service.findPrinterOrders(7);

        expect(cache.wrap).not.toHaveBeenCalled();
      });

    });

    it('does not re-send an order the shop has already printed', async () => {
      // `{ not: 'AWAITING_PAYMENT' }` matched PRINTED and SENT too, so every
      // poll handed the print client work it had already done.
      const where = (
        await service
          .findPrinterOrders(7)
          .then(() => prisma.printOrder.findMany.mock.calls[0][0].where)
      ) as any;

      expect(where.status).not.toEqual({ not: 'AWAITING_PAYMENT' });
      for (const done of ['PRINTED', 'SENT', 'AWAITING_PAYMENT']) {
        expect(where.status).not.toBe(done);
      }
    });

    /**
     * `payments: true` returned the whole transaction row, so the shop received
     * the customer's gateway blobs — including a live `gatewayPageUrl` — right
     * beside a `fileProcess` select that was narrowed to two columns precisely
     * to stop that kind of leak.
     */
    it('never hands the gateway record to the shop', async () => {
      await service.findPrinterOrders(7);

      const payments =
        prisma.printOrder.findMany.mock.calls[0][0].include.payments;

      expect(payments.select).toBeDefined();
      for (const leaked of [
        'initResponse',
        'callbackPayload',
        'validationResponse',
        'gatewayPageUrl',
        'cardType',
        'riskLevel',
        'bankTranId',
      ]) {
        expect(payments.select[leaked]).toBeUndefined();
      }
      expect(payments.select.status).toBe(true);
    });

    /**
     * #7. The print client wrote `PrintOrderProgress` on every tick and nothing
     * read it, so `NEEDS_ATTENTION` and its `attentionReason` reached the
     * database and no human ever saw them.
     */
    it('carries the machine progress the shop needs to act on a jam', async () => {
      await service.findPrinterOrders(7);

      expect(
        prisma.printOrder.findMany.mock.calls[0][0].include.progress,
      ).toBe(true);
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
        {
          id: 1,
          printerId: 5,
          status: 'RECEIVED',
          plainSheetsRequired: 3,
          bannerSheetsRequired: 1,
        },
      ]);

      await expect(service.updateStatuses(7, updates)).resolves.toEqual({
        success: true,
        updatedCount: 1,
      });
      // Two writes now: the guarded status move, then the guarded claim on the
      // order's paper. The status write is the first.
      expect(prisma.printOrder.updateMany).toHaveBeenCalledTimes(2);
      expect(prisma.printOrder.updateMany.mock.calls[0][0].data).toEqual({
        status: 'PRINTED',
      });
    });

    /**
     * #9. The rank comparison used to run against a snapshot and the write went
     * out unconditionally, so two overlapping batches could still walk an order
     * backwards — the one thing the rank check exists to prevent.
     */
    it('carries the forward-only guard into the write itself', async () => {
      prisma.printOrder.findMany.mockResolvedValue([
        { id: 1, printerId: 5, status: 'RECEIVED' },
      ]);

      await service.updateStatuses(7, {
        orderStatus: [{ id: 1, status: 'PRINTED' as any }],
      });

      const { where } = prisma.printOrder.updateMany.mock.calls[0][0];
      expect(where).toMatchObject({ id: 1, printerId: 5 });
      // Every rank at or below the target, and never AWAITING_PAYMENT: a row
      // that moved under us matches nothing.
      expect([...where.status.in].sort()).toEqual(['PRINTED', 'RECEIVED']);
    });

    it('rolls the batch back when a row moved underneath it', async () => {
      prisma.printOrder.findMany.mockResolvedValue([
        { id: 1, printerId: 5, status: 'RECEIVED' },
      ]);
      prisma.printOrder.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.updateStatuses(7, {
          orderStatus: [{ id: 1, status: 'PRINTED' as any }],
        }),
      ).rejects.toThrow(BadRequestException);
    });

    /**
     * The reprint guard. A shop marks a job PRINTED, polls ~10s later, and if
     * the cached page still lists it the job runs a second time. The bump has
     * to happen after the transaction commits: inside it, a rollback would
     * invalidate for nothing and a concurrent poll could repopulate the cache
     * from the pre-commit snapshot and pin the stale list for a whole TTL.
     */
    it('retires the printer’s cached queue once the batch commits', async () => {
      prisma.printOrder.findMany.mockResolvedValue([
        { id: 1, printerId: 5, status: 'RECEIVED' },
      ]);

      await service.updateStatuses(7, {
        orderStatus: [{ id: 1, status: 'PRINTED' as any }],
      });

      expect(cache.invalidate).toHaveBeenCalledWith('queue', 5);
    });

    it('does not let SENT be walked back to RECEIVED by the guard alone', async () => {
      // The pre-check refuses this for a better message; the guard is what
      // holds if the row changes after that check.
      prisma.printOrder.findMany.mockResolvedValue([
        { id: 1, printerId: 5, status: 'RECEIVED' },
      ]);

      await service.updateStatuses(7, {
        orderStatus: [{ id: 1, status: 'RECEIVED' as any }],
      });

      const { where } = prisma.printOrder.updateMany.mock.calls[0][0];
      expect(where.status.in).toEqual(['RECEIVED']);
    });

    // ── Tier 5: transitions and batch atomicity ────────────────────────────────

    it('404s a user with no printer connected, before reading any order', async () => {
      // The 404 now comes from the shared identity resolver, which throws it
      // for a cached null just as the inline findUnique used to.
      deviceIdentity.resolvePrinterIdentity.mockRejectedValue(
        new NotFoundException('No printer connected to this user'),
      );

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

    /**
     * Paper leaves the tray here — the one point in the system where a job is
     * known to have actually been produced.
     *
     * The status transition above is deliberately idempotent (a retried batch
     * is a success, not a 400), and the print client does retry: the poll logs
     * in docs/thingstodo.md show it re-reporting orders it has already marked
     * printed. So the decrement cannot key off the transition — it keys off
     * `paperDeductedAt`, and these cases are what pin that.
     */
    /**
     * Backward compatibility with print clients that predate per-cassette
     * paper.
     *
     * The fleet updates on its own schedule and an old binary can run against
     * this backend for weeks. Such a client never calls
     * `POST /api/printer/paper/consume`, so `plainSheetsConsumed` stays 0 and
     * every one of these cases must behave exactly as it did before the
     * feature shipped.
     */
    describe('paper deduction (old print client)', () => {
      const oldClientOrder = (plainSheetsRequired = 6) =>
        prisma.printOrder.findMany.mockResolvedValue([
          {
            id: 1,
            printerId: 5,
            status: 'RECEIVED',
            plainSheetsRequired,
            bannerSheetsRequired: 1,
            // Never reported a chunk, because it does not know how to.
            plainSheetsConsumed: 0,
          },
        ]);

      const claimOld = () =>
        prisma.printOrder.updateMany
          .mockResolvedValueOnce({ count: 1 })
          .mockResolvedValueOnce({ count: 1 });

      it('accepts the exact body an old client sends', async () => {
        // No new required fields: {id, status} is still the whole contract.
        oldClientOrder();
        claimOld();

        await expect(
          service.updateStatuses(7, {
            orderStatus: [{ id: 1, status: 'PRINTED' as any }],
          }),
        ).resolves.toMatchObject({ success: true, updatedCount: 1 });
      });

      it('takes the whole order out of cassette 1, as it always did', async () => {
        oldClientOrder(6);
        claimOld();

        await service.updateStatuses(7, {
          orderStatus: [{ id: 1, status: 'PRINTED' as any }],
        });

        expect(prisma.printer.update).toHaveBeenCalledWith({
          where: { id: 5 },
          data: {
            storedPlainPagesC1: { decrement: 6 },
            storedPlainPages: { decrement: 6 },
            storedBannerPages: { decrement: 1 },
          },
        });
      });

      /**
       * The legacy column is the rollback escape hatch: if deploy.ps1 rolls
       * the image back, the previous release reads `storedPlainPages` to
       * decide whether a shop can accept work.
       *
       * It must therefore stay equal to what that release would have computed
       * — no more, no less. An earlier draft of this feature decremented it
       * per chunk AND again in full here, which halved a shop's apparent
       * stock and would have refused orders the machine could print.
       */
      it('keeps the legacy pool equal to the sheets the order really took', async () => {
        oldClientOrder(6);
        claimOld();

        await service.updateStatuses(7, {
          orderStatus: [{ id: 1, status: 'PRINTED' as any }],
        });

        const { data } = prisma.printer.update.mock.calls[0][0];
        expect(data.storedPlainPages).toEqual({ decrement: 6 });
        // And the two views of plain paper agree with each other.
        expect(data.storedPlainPages).toEqual(data.storedPlainPagesC1);
      });

      it('is still exactly-once when an old client re-sends PRINTED', async () => {
        // Old clients retry a status they already sent; that has always been
        // safe and must stay safe.
        oldClientOrder();
        prisma.printOrder.updateMany
          .mockResolvedValueOnce({ count: 1 })
          .mockResolvedValueOnce({ count: 0 });

        await service.updateStatuses(7, {
          orderStatus: [{ id: 1, status: 'PRINTED' as any }],
        });

        expect(prisma.printer.update).not.toHaveBeenCalled();
      });
    });

    describe('paper deduction', () => {
      const received = (
        plainSheetsRequired = 6,
        bannerSheetsRequired = 1,
        plainSheetsConsumed = 0,
      ) =>
        prisma.printOrder.findMany.mockResolvedValue([
          {
            id: 1,
            printerId: 5,
            status: 'RECEIVED',
            plainSheetsRequired,
            bannerSheetsRequired,
            // What the client already reported chunk by chunk while printing.
            // Zero here means it reported nothing, so the claim below settles
            // the whole order — which is what every case in this block that
            // predates per-cassette stock was written to assert.
            plainSheetsConsumed,
          },
        ]);

      /** Status write succeeds; the paper claim resolves to `claimed`. */
      const claim = (claimed: boolean) =>
        prisma.printOrder.updateMany
          .mockResolvedValueOnce({ count: 1 })
          .mockResolvedValueOnce({ count: claimed ? 1 : 0 });

      it('takes the order’s sheets out of both trays when it prints', async () => {
        received(6, 1);
        claim(true);

        await service.updateStatuses(7, {
          orderStatus: [{ id: 1, status: 'PRINTED' as any }],
        });

        expect(prisma.printer.update).toHaveBeenCalledWith({
          where: { id: 5 },
          // `decrement`, not a computed absolute: a refill landing at the same
          // moment has to add to whatever this leaves behind. Both pools move
          // together, from the same claimed order.
          data: {
            storedPlainPagesC1: { decrement: 6 },
            storedPlainPages: { decrement: 6 },
            storedBannerPages: { decrement: 1 },
          },
        });
      });

      it('claims the order by its deduction timestamp, not by its status', async () => {
        received();
        claim(true);

        await service.updateStatuses(7, {
          orderStatus: [{ id: 1, status: 'PRINTED' as any }],
        });

        const { where, data } = prisma.printOrder.updateMany.mock.calls[1][0];
        expect(where).toEqual({ id: 1, paperDeductedAt: null });
        expect(data.paperDeductedAt).toBeInstanceOf(Date);
      });

      it('does not deduct twice when the client re-reports a printed order', async () => {
        // The second call claims nothing: another run already set the
        // timestamp. Without this guard every retried poll would empty the
        // tray a little further for a job printed once.
        received();
        claim(false);

        await service.updateStatuses(7, {
          orderStatus: [{ id: 1, status: 'PRINTED' as any }],
        });

        expect(prisma.printer.update).not.toHaveBeenCalled();
      });

      it('deducts for SENT too, since RECEIVED may skip PRINTED entirely', async () => {
        received(4, 1);
        claim(true);

        await service.updateStatuses(7, {
          orderStatus: [{ id: 1, status: 'SENT' as any }],
        });

        expect(prisma.printer.update).toHaveBeenCalledWith({
          where: { id: 5 },
          data: {
            storedPlainPagesC1: { decrement: 4 },
            storedPlainPages: { decrement: 4 },
            storedBannerPages: { decrement: 1 },
          },
        });
      });

      /**
       * The per-chunk half of the deduction. Plain paper now leaves the
       * cassettes while the order is still printing, so by the time an order
       * reaches PRINTED its sheets are normally already gone and this claim
       * settles nothing at all.
       */
      it('settles nothing when the client reported every sheet it printed', async () => {
        received(6, 1, 6);
        claim(true);

        await service.updateStatuses(7, {
          orderStatus: [{ id: 1, status: 'PRINTED' as any }],
        });

        expect(prisma.printer.update).toHaveBeenCalledWith({
          where: { id: 5 },
          data: {
            storedPlainPagesC1: { decrement: 0 },
            storedPlainPages: { decrement: 0 },
            storedBannerPages: { decrement: 1 },
          },
        });
      });

      it('settles only the gap a client left behind', async () => {
        // Printed all six, reported four, then died before reporting the rest.
        // Those two sheets really are missing from the tray, and this claim is
        // the only thing that will ever charge for them.
        received(6, 1, 4);
        claim(true);

        await service.updateStatuses(7, {
          orderStatus: [{ id: 1, status: 'PRINTED' as any }],
        });

        expect(prisma.printer.update).toHaveBeenCalledWith({
          where: { id: 5 },
          data: {
            storedPlainPagesC1: { decrement: 2 },
            storedPlainPages: { decrement: 2 },
            storedBannerPages: { decrement: 1 },
          },
        });
      });

      it('never hands sheets back when more was reported than priced', async () => {
        // A client that reported more than the order was priced for has
        // already had every one of those sheets deducted per chunk. A negative
        // decrement here would put them back on the shelf.
        received(6, 1, 9);
        claim(true);

        await service.updateStatuses(7, {
          orderStatus: [{ id: 1, status: 'PRINTED' as any }],
        });

        const { data } = prisma.printer.update.mock.calls[0][0];
        expect(data.storedPlainPagesC1).toEqual({ decrement: 0 });
      });

      it('deducts only once across PRINTED then SENT', async () => {
        // PRINTED claims the paper; the later SENT finds the timestamp set.
        received();
        claim(true);

        await service.updateStatuses(7, {
          orderStatus: [{ id: 1, status: 'PRINTED' as any }],
        });
        expect(prisma.printer.update).toHaveBeenCalledTimes(1);

        prisma.printOrder.findMany.mockResolvedValue([
          {
            id: 1,
            printerId: 5,
            status: 'PRINTED',
            plainSheetsRequired: 6,
            bannerSheetsRequired: 1,
          },
        ]);
        claim(false);

        await service.updateStatuses(7, {
          orderStatus: [{ id: 1, status: 'SENT' as any }],
        });
        expect(prisma.printer.update).toHaveBeenCalledTimes(1);
      });

      it('leaves the tray alone when the status write is rolled back', async () => {
        // A row that moved underneath the batch fails the whole transaction —
        // the paper must not move either.
        received();
        prisma.printOrder.updateMany.mockResolvedValue({ count: 0 });

        await expect(
          service.updateStatuses(7, {
            orderStatus: [{ id: 1, status: 'PRINTED' as any }],
          }),
        ).rejects.toThrow(BadRequestException);

        expect(prisma.printer.update).not.toHaveBeenCalled();
      });

      it('still deducts on an OFFLINE printer', async () => {
        // update-status is deliberately never gated on printer state. An
        // operator must be able to close a machine down and still mark work
        // done — including work printed by hand — and the paper accounting has
        // to follow, or a retired printer's stock is wrong forever.
        prisma.printer.findUnique.mockResolvedValue({
          id: 5,
          connectedUserId: 9,
          state: 'OFFLINE',
          storedPlainPages: 10000,
          storedPlainPagesC1: 10000,
          storedPlainPagesC2: 0,
          minPlainPageThreshold: 30,
          storedBannerPages: 10000,
          minBannerPageThreshold: 0,
        });
        received(6, 1);
        claim(true);

        await expect(
          service.updateStatuses(7, {
            orderStatus: [{ id: 1, status: 'PRINTED' as any }],
          }),
        ).resolves.toMatchObject({ success: true });

        expect(prisma.printer.update).toHaveBeenCalledWith({
          where: { id: 5 },
          data: {
            storedPlainPagesC1: { decrement: 6 },
            storedPlainPages: { decrement: 6 },
            storedBannerPages: { decrement: 1 },
          },
        });
      });

      it('deducts each order in a batch against its own sheet count', async () => {
        prisma.printOrder.findMany.mockResolvedValue([
          {
            id: 1,
            printerId: 5,
            status: 'RECEIVED',
            plainSheetsRequired: 3,
            bannerSheetsRequired: 1,
          },
          {
            id: 2,
            printerId: 5,
            status: 'RECEIVED',
            plainSheetsRequired: 11,
            bannerSheetsRequired: 1,
          },
        ]);
        prisma.printOrder.updateMany.mockResolvedValue({ count: 1 });

        await service.updateStatuses(7, {
          orderStatus: [
            { id: 1, status: 'PRINTED' as any },
            { id: 2, status: 'PRINTED' as any },
          ],
        });

        expect(
          prisma.printer.update.mock.calls.map(
            (c: any[]) => c[0].data.storedPlainPages.decrement,
          ),
        ).toEqual([3, 11]);
      });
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
      // Two writes per order — the status move and the paper claim — all four
      // inside the single transaction above.
      expect(prisma.printOrder.updateMany).toHaveBeenCalledTimes(4);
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

    it('scopes the order to the printer the device belongs to, and to paid orders', async () => {
      await service.reportProgress(9, 42, progress);

      expect(prisma.printOrder.findFirst).toHaveBeenCalledWith({
        // #10: the same paid-order clause the other three printer-facing paths
        // use. Without it a device could report progress against an unpaid
        // order, which — now that findOne returns `progress` — would say which
        // unpaid orders a printer has.
        where: {
          id: 42,
          printerId: 5,
          status: { not: 'AWAITING_PAYMENT' },
          payments: { some: { status: 'SUCCESS' } },
        },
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

    // `progress` is embedded in the cached queue page, so without this bump a
    // NEEDS_ATTENTION report — the jam someone is meant to walk over and clear
    // — would sit invisible behind a stale page. That is the whole reason
    // progress is in that payload (#7).
    it('retires the printer’s cached queue so a jam is visible', async () => {
      await service.reportProgress(9, 42, progress);

      expect(cache.invalidate).toHaveBeenCalledWith('queue', 5);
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

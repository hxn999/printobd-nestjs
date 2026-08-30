import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { PrinterService } from './printer.service';
import { autoMock } from '../test/auto-mock';
import { PrismaService } from '../prisma/prisma.service';
import { CacheService } from '../lib/cache/cache.service';
import { fakeCacheService } from '../test/cache-test-double';
import { DeviceIdentityService } from '../devices/device-identity.service';

describe('PrinterService', () => {
  let service: PrinterService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [PrinterService],
    })
      .useMocker(autoMock)
      .compile();

    service = module.get<PrinterService>(PrinterService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});

/**
 * Which writes retire the cached printer identity, and — just as importantly —
 * which do not.
 *
 * `DeviceIdentityService.resolvePrinterIdentity` caches `{ id,
 * connectedUserId, state }` for 60s and it is read on every device check-in
 * and every poll of a shop's queue. These are the writers that can make that
 * copy wrong.
 */
describe('PrinterService (identity cache invalidation)', () => {
  let service: PrinterService;
  let prisma: any;
  let cache: ReturnType<typeof fakeCacheService>;
  let deviceIdentity: any;

  const printer = { id: 5, connectedUserId: 9, state: 'ONLINE' };

  beforeEach(async () => {
    prisma = {
      printer: {
        findUnique: jest.fn().mockResolvedValue(printer),
        create: jest.fn().mockResolvedValue(printer),
        update: jest.fn().mockResolvedValue(printer),
        delete: jest.fn().mockResolvedValue(printer),
      },
      printingPoint: { findUnique: jest.fn().mockResolvedValue({ id: 1 }) },
      user: { findUnique: jest.fn().mockResolvedValue({ id: 9 }) },
      $transaction: jest.fn((fn: any) => fn(prisma)),
    };
    cache = fakeCacheService();
    deviceIdentity = {
      resolve: jest.fn().mockResolvedValue({ printerId: printer.id }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PrinterService,
        { provide: PrismaService, useValue: prisma },
        { provide: CacheService, useValue: cache },
        { provide: DeviceIdentityService, useValue: deviceIdentity },
      ],
    }).compile();

    service = module.get(PrinterService);
  });

  it('retires the cache when a printer is created', async () => {
    // A new printer can claim a connectedUserId whose "no printer for this
    // user" answer is already cached as a null.
    await service.create({ printingPointId: 1, connectedUserId: 9 } as any);

    expect(cache.invalidate).toHaveBeenCalledWith('printer');
  });

  it('retires the cache when a printer is updated', async () => {
    // The route that takes a machine OFFLINE. That has to stop its queue on
    // the next poll, not up to 60 seconds later.
    await service.update(5, { state: 'OFFLINE' } as any);

    expect(cache.invalidate).toHaveBeenCalledWith('printer');
  });

  it('retires the cache when a printer is deleted', async () => {
    await service.remove(5);

    expect(cache.invalidate).toHaveBeenCalledWith('printer');
  });

  /**
   * The negative case, and the one worth keeping: `addPaper` touches only
   * `storedPlainPages`, which is deliberately absent from the cached identity
   * because it moves mid-print. Invalidating here would be cargo-culting —
   * and would throw away every shop's identity on a routine paper refill.
   */
  it('does not retire the cache on a paper refill', async () => {
    await service.addPaper(5, { addPages: 500 } as any);

    expect(cache.invalidate).not.toHaveBeenCalled();
  });

  /** Same as above, for the independent blue banner pool. */
  it('does not retire the cache on a banner paper refill', async () => {
    await service.addBannerPaper(5, { addPages: 500 } as any);

    expect(cache.invalidate).not.toHaveBeenCalled();
  });

  it('adds to storedBannerPages, not storedPlainPages', async () => {
    await service.addBannerPaper(5, { addPages: 500 } as any);

    expect(prisma.printer.update).toHaveBeenCalledWith({
      where: { id: 5 },
      data: { storedBannerPages: { increment: 500 } },
    });
  });
});

/**
 * Which cassette the print client is sent to, and what happens when it reports
 * back.
 *
 * The tray is asked for once per chunk rather than once per order, so these
 * two behaviours are joined at the hip: consumption has to move the counts
 * while an order is still printing, or the tray answer could never change
 * mid-order and the whole feature would collapse into "pick a tray at the
 * start".
 */
describe('PrinterService (per-cassette paper)', () => {
  let service: PrinterService;
  let prisma: any;
  let deviceIdentity: any;

  const PRINTER_ID = 5;

  const withCassettes = (c1: number, c2: number, thresholdC1 = 30) =>
    prisma.printer.findUnique.mockResolvedValue({
      storedPlainPagesC1: c1,
      storedPlainPagesC2: c2,
      minPlainPageThresholdC1: thresholdC1,
    });

  beforeEach(async () => {
    prisma = {
      printer: { findUnique: jest.fn(), update: jest.fn() },
      printOrder: {
        findFirst: jest.fn().mockResolvedValue({ id: 42 }),
        update: jest.fn(),
      },
      printerPaperConsumption: { create: jest.fn() },
      $transaction: jest.fn((fn: any) => fn(prisma)),
    };
    deviceIdentity = {
      resolve: jest.fn().mockResolvedValue({ printerId: PRINTER_ID }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PrinterService,
        { provide: PrismaService, useValue: prisma },
        { provide: CacheService, useValue: fakeCacheService() },
        { provide: DeviceIdentityService, useValue: deviceIdentity },
      ],
    }).compile();

    service = module.get(PrinterService);
  });

  describe('nextPaperTray', () => {
    it('uses cassette 1 while it is above its switch point', async () => {
      withCassettes(200, 500);

      await expect(service.nextPaperTray(9, 'dev-1')).resolves.toEqual({
        tray: 'cassette-1',
        cassette_1_sheets: 200,
        cassette_2_sheets: 500,
      });
    });

    it('switches to cassette 2 once cassette 1 reaches its switch point', async () => {
      // Inclusive: "switch at 30" means 30 is already too few, matching the
      // strict `>` the service uses.
      withCassettes(30, 500);

      await expect(service.nextPaperTray(9, 'dev-1')).resolves.toMatchObject({
        tray: 'cassette-2',
      });
    });

    it('stays on cassette 1 when cassette 2 is empty', async () => {
      // This used to answer 'cassette-2', on the reasoning that running out for
      // real is the printer's own media-empty-error to report. It is not: the
      // fielded Canon reports a source it cannot feed from as a *warning*,
      // because it still has other trays it has not been allowed to use. Naming
      // a tray is what takes that freedom away, so routing to a cassette known
      // to be empty pins the client to a source that cannot deliver — and on
      // single-cassette hardware, storedPlainPagesC2 is permanently 0, so this
      // fired the moment cassette 1 crossed its switch point.
      //
      // Refusing work is still not this method's job; that is
      // assertPaperAvailable, at placement.
      withCassettes(0, 0);

      await expect(service.nextPaperTray(9, 'dev-1')).resolves.toMatchObject({
        tray: 'cassette-1',
      });
    });

    it('stays on cassette 1 past its switch point when cassette 2 has nothing', async () => {
      withCassettes(30, 0);

      await expect(service.nextPaperTray(9, 'dev-1')).resolves.toMatchObject({
        tray: 'cassette-1',
      });
    });

    it('reads the counts fresh rather than through the identity cache', async () => {
      // DeviceIdentityService.resolvePrinterIdentity caches {id, connectedUser,
      // state} and its doc comment forbids paper counts riding along, because
      // they move inside the consumption transaction. This pins that we go to
      // the database for them.
      withCassettes(200, 500);

      await service.nextPaperTray(9, 'dev-1');

      expect(prisma.printer.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: PRINTER_ID } }),
      );
    });

    it('refuses a device that resolves to no printer', async () => {
      prisma.printer.findUnique.mockResolvedValue(null);

      await expect(service.nextPaperTray(9, 'dev-1')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('consumePaper', () => {
    const report = (over: Partial<any> = {}) => ({
      device_id: 'dev-1',
      order_id: 42,
      idem_key: 'printo:42:1:1:1',
      cassette: 1,
      sheets: 6,
      ...over,
    });

    it('takes the sheets out of the cassette that produced them', async () => {
      await expect(service.consumePaper(9, report({ cassette: 2 }) as any))
        .resolves.toEqual({ success: true, duplicate: false });

      expect(prisma.printer.update).toHaveBeenCalledWith({
        where: { id: PRINTER_ID },
        data: {
          storedPlainPagesC2: { decrement: 6 },
          storedPlainPages: { decrement: 6 },
        },
      });
    });

    it('credits the order so the placement check stops counting those sheets', async () => {
      await service.consumePaper(9, report() as any);

      expect(prisma.printOrder.update).toHaveBeenCalledWith({
        where: { id: 42 },
        data: { plainSheetsConsumed: { increment: 6 } },
      });
    });

    it('deducts once when the same chunk is reported twice', async () => {
      // The paper is already spent by the time a retry arrives. Dropping the
      // report would overstate stock forever; applying it twice would
      // understate it. The unique index is what makes the retry safe, and a
      // duplicate is a success rather than a conflict.
      prisma.printerPaperConsumption.create.mockRejectedValueOnce({
        code: 'P2002',
      });

      await expect(service.consumePaper(9, report() as any)).resolves.toEqual({
        success: true,
        duplicate: true,
      });

      expect(prisma.printer.update).not.toHaveBeenCalled();
      expect(prisma.printOrder.update).not.toHaveBeenCalled();
    });

    it('records the key and the deduction in one transaction', async () => {
      // A crash between the two must not leave a key recorded against paper
      // that was never taken, or the retry that follows would be swallowed as
      // a duplicate and the sheets lost.
      await service.consumePaper(9, report() as any);

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    });

    it('refuses an order belonging to another printer', async () => {
      // Scoped by printerId, so a valid session plus a guessed order id is not
      // enough to charge someone else's tray.
      prisma.printOrder.findFirst.mockResolvedValue(null);

      await expect(service.consumePaper(9, report() as any)).rejects.toThrow(
        NotFoundException,
      );
      expect(prisma.printer.update).not.toHaveBeenCalled();
    });
  });
});

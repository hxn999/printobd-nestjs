import { Test, TestingModule } from '@nestjs/testing';
import { PrinterService } from './printer.service';
import { autoMock } from '../test/auto-mock';
import { PrismaService } from '../prisma/prisma.service';
import { CacheService } from '../lib/cache/cache.service';
import { fakeCacheService } from '../test/cache-test-double';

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

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PrinterService,
        { provide: PrismaService, useValue: prisma },
        { provide: CacheService, useValue: cache },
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

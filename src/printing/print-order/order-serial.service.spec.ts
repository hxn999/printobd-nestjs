import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from 'src/prisma/prisma.service';
import { OrderSerialService } from './order-serial.service';
import { serialDayParts } from 'src/lib/util/order-serial';

/**
 * The serial is what a customer is called by at the counter, so the properties
 * that matter are: it starts at 100 each day, it counts up, each printer counts
 * independently, and an order that already has one never gets renumbered.
 */
describe('OrderSerialService', () => {
  let service: OrderSerialService;
  let prisma: any;

  /** The day the code under test will compute for "now". */
  const today = serialDayParts();

  const order = { id: 42, printerId: 5, serialNo: null };

  /** Stands in for the counter table: `${printerId}|${date}` -> lastSeq. */
  let counters: Map<string, number>;

  beforeEach(async () => {
    counters = new Map();

    prisma = {
      printOrder: {
        findUnique: jest.fn().mockResolvedValue(order),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      // Mirrors the INSERT ... ON CONFLICT DO UPDATE: first call for a key
      // returns 100, every later call returns one more.
      $queryRaw: jest
        .fn()
        .mockImplementation((_strings: any, ...values: any[]) => {
          const [printerId, date, first] = values;
          const key = `${printerId}|${(date as Date).toISOString()}`;
          const next = counters.has(key) ? counters.get(key)! + 1 : first;
          counters.set(key, next);
          return Promise.resolve([{ lastSeq: next }]);
        }),
      $transaction: jest.fn((arg: any) =>
        typeof arg === 'function' ? arg(prisma) : Promise.all(arg),
      ),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OrderSerialService,
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();

    service = module.get(OrderSerialService);
  });

  it("numbers a printer's first order of the day DD-100", async () => {
    await expect(service.assignSerial(42)).resolves.toBe(`${today.day}-100`);
  });

  it('counts up for the same printer on the same day', async () => {
    await service.assignSerial(42);

    await expect(service.assignSerial(42)).resolves.toBe(`${today.day}-101`);
  });

  it('counts each printer independently', async () => {
    // Printer 5 takes five orders; printer 6's first order is still DD-100.
    for (let i = 0; i < 5; i++) await service.assignSerial(42);

    prisma.printOrder.findUnique.mockResolvedValue({
      id: 43,
      printerId: 6,
      serialNo: null,
    });

    await expect(service.assignSerial(43)).resolves.toBe(`${today.day}-100`);
  });

  it('writes the date and sequence alongside the rendered serial', async () => {
    await service.assignSerial(42);

    expect(prisma.printOrder.updateMany).toHaveBeenCalledWith({
      // `serialNo: null` is the concurrency guard: a second settlement that
      // reaches here must not overwrite a number already handed out.
      where: { id: 42, serialNo: null },
      data: {
        serialDate: today.dateOnly,
        serialSeq: 100,
        serialNo: `${today.day}-100`,
      },
    });
  });

  it('keeps the serial an order already has', async () => {
    // A gateway can send both a browser callback and an IPN for one payment.
    prisma.printOrder.findUnique.mockResolvedValue({
      id: 42,
      printerId: 5,
      serialNo: '08-107',
    });

    await expect(service.assignSerial(42)).resolves.toBe('08-107');
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.printOrder.updateMany).not.toHaveBeenCalled();
  });

  it('yields to the winner when another settlement numbered the order first', async () => {
    prisma.printOrder.updateMany.mockResolvedValue({ count: 0 });
    prisma.printOrder.findUnique
      .mockResolvedValueOnce(order)
      .mockResolvedValueOnce({ serialNo: `${today.day}-100` });

    await expect(service.assignSerial(42)).resolves.toBe(`${today.day}-100`);
  });

  it('returns null for an order that does not exist', async () => {
    prisma.printOrder.findUnique.mockResolvedValue(null);

    await expect(service.assignSerial(999)).resolves.toBeNull();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });
});

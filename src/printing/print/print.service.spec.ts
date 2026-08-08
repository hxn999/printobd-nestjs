import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { PrintService } from './print.service';
import { PrismaService } from 'src/prisma/prisma.service';

/**
 * Guards docs/hardening-plan.md #4. A print carries the price of a line item and
 * joins to the customer's document, and the whole controller used to be
 * unauthenticated. As in file-process.service.spec.ts the assertions are about
 * the `where` clause Prisma is handed: that clause *is* the access control.
 */
describe('PrintService (ownership scoping)', () => {
  let service: PrintService;
  let prisma: {
    print: {
      findFirst: jest.Mock;
      findMany: jest.Mock;
      count: jest.Mock;
    };
  };

  beforeEach(async () => {
    prisma = {
      print: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [PrintService, { provide: PrismaService, useValue: prisma }],
    }).compile();

    service = module.get(PrintService);
  });

  const whereOf = (mock: jest.Mock) => mock.mock.calls[0][0].where;

  describe('a caller with no identity is refused, never served unfiltered', () => {
    it.each([
      ['findOne', () => service.findOne(1, {})],
      ['findMine', () => service.findMine({})],
    ])('%s', async (_name, call) => {
      await expect(call()).rejects.toThrow(ForbiddenException);
      expect(prisma.print.findFirst).not.toHaveBeenCalled();
      expect(prisma.print.findMany).not.toHaveBeenCalled();
    });
  });

  describe('findMine', () => {
    it('scopes an authenticated caller through the parent order', async () => {
      await service.findMine({ userId: 7, anonId: 'ignored-when-signed-in' });

      expect(whereOf(prisma.print.findMany)).toEqual({
        printOrder: { userId: 7 },
      });
    });

    it('scopes a guest to unclaimed orders only', async () => {
      await service.findMine({ anonId: 'anon-a' });

      // `userId: null` is the point: an order since claimed by an account is out
      // of reach even for someone who still holds the old anonId.
      expect(whereOf(prisma.print.findMany)).toEqual({
        printOrder: { userId: null, anonId: 'anon-a' },
      });
    });

    it("never lets a printer clause widen the caller's own listing", async () => {
      await service.findMine({ userId: 7 });

      expect(whereOf(prisma.print.findMany)).not.toHaveProperty('OR');
    });

    it('clamps the page size so ?limit=1000000 cannot dump the table', async () => {
      await service.findMine({ userId: 7 }, 1, 1_000_000);

      expect(prisma.print.findMany.mock.calls[0][0].take).toBe(100);
    });
  });

  describe('findOne', () => {
    it('lets the owner through, or the printer of a *paid* order', async () => {
      prisma.print.findFirst.mockResolvedValue({ id: 3 });

      await service.findOne(3, { userId: 7 });

      expect(whereOf(prisma.print.findFirst)).toEqual({
        id: 3,
        OR: [
          { printOrder: { userId: 7 } },
          {
            printOrder: {
              printer: { connectedUserId: 7 },
              payments: { some: { status: 'SUCCESS' } },
            },
          },
        ],
      });
    });

    it('gives a guest no printer path at all', async () => {
      prisma.print.findFirst.mockResolvedValue({ id: 3 });

      await service.findOne(3, { anonId: 'anon-a' });

      expect(whereOf(prisma.print.findFirst)).toEqual({
        id: 3,
        printOrder: { userId: null, anonId: 'anon-a' },
      });
    });

    it('404s a row the caller cannot see, same as a missing one', async () => {
      prisma.print.findFirst.mockResolvedValue(null);

      await expect(service.findOne(3, { userId: 8 })).rejects.toThrow(
        NotFoundException,
      );
    });

    it('never selects the R2 object key or legacy public URL', async () => {
      prisma.print.findFirst.mockResolvedValue({ id: 3 });

      await service.findOne(3, { userId: 7 });

      const fileProcessSelect =
        prisma.print.findFirst.mock.calls[0][0].select.fileProcess.select;
      expect(fileProcessSelect).not.toHaveProperty('fileKey');
      expect(fileProcessSelect).not.toHaveProperty('fileUrl');
    });
  });

  describe('findAll', () => {
    it('is deliberately unscoped — the PRINT_READ permission is the control', async () => {
      await service.findAll(1, 10);

      expect(prisma.print.findMany.mock.calls[0][0].where).toBeUndefined();
    });
  });
});

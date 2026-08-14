import { NotFoundException } from '@nestjs/common';
import { FeedbackService } from './feedback.service';

/**
 * The two things this service has to get right pull in opposite directions.
 *
 * It must never attach a review to an order the caller does not own — that is
 * the same ownership rule every other order-touching service enforces, and the
 * only place a client-supplied id is trusted enough to break it.
 *
 * And it must never *refuse* a submission for want of an order, because the
 * form is open on the site to people who have never printed anything, and those
 * are the answers most worth having. A regression in either direction is silent:
 * one leaks, the other quietly drops feedback nobody knows was sent.
 */
describe('FeedbackService', () => {
  const USER = { userId: 4, anonId: null };
  const GUEST = { userId: null, anonId: 'g'.repeat(43) };
  const NOBODY = { userId: null, anonId: null };

  let prisma: any;
  let service: FeedbackService;

  beforeEach(() => {
    prisma = {
      printOrder: {
        findFirst: jest.fn(async () => ({ id: 77 })),
      },
      feedback: {
        create: jest.fn(async ({ data }: any) => ({ id: 1, ...data })),
        findMany: jest.fn(async () => []),
        count: jest.fn(async () => 0),
        aggregate: jest.fn(async () => ({
          _avg: { rating: null },
          _count: { _all: 0 },
        })),
        groupBy: jest.fn(async () => []),
      },
      $queryRaw: jest.fn(async () => []),
    };
    service = new FeedbackService(prisma);
  });

  /** The `where` the service handed Prisma on its order lookup. */
  const orderWhere = () => prisma.printOrder.findFirst.mock.calls[0][0].where;

  describe('create', () => {
    it('scopes an explicit printOrderId to the caller, so a foreign id cannot be reviewed', async () => {
      // Without the ownership clause in this `where`, any integer in the body
      // attaches a one-star review to a stranger's order.
      await service.create({ rating: 1, printOrderId: 77 }, USER);

      expect(orderWhere()).toEqual({ id: 77, userId: 4 });
    });

    it('404s on an order the caller does not own, and writes nothing', async () => {
      // 404 rather than 403: a 403 confirms the row exists, which is what a
      // caller probing ids is after. Same rule as PrintOrderService.findOne.
      prisma.printOrder.findFirst.mockResolvedValue(null);

      await expect(
        service.create({ rating: 1, printOrderId: 999 }, USER),
      ).rejects.toBeInstanceOf(NotFoundException);

      expect(prisma.feedback.create).not.toHaveBeenCalled();
    });

    it('404s an explicit id from a caller with no identity, rather than storing it unverified', async () => {
      // The permissive path below exists for callers who send *no* id. Naming
      // one you cannot possibly own is the other thing, and must not be
      // rewarded with a row pointing at that order.
      await expect(
        service.create({ rating: 1, printOrderId: 77 }, NOBODY),
      ).rejects.toBeInstanceOf(NotFoundException);

      expect(prisma.feedback.create).not.toHaveBeenCalled();
      expect(prisma.printOrder.findFirst).not.toHaveBeenCalled();
    });

    it('matches a guest only on unclaimed orders carrying their anonId', async () => {
      // `userId: null` is load-bearing: without it a guest cookie would match an
      // order that has since been claimed by a signed-in account.
      await service.create({ rating: 5 }, GUEST);

      expect(orderWhere()).toEqual({ userId: null, anonId: GUEST.anonId });
    });

    it('attaches to the caller newest order when no id is sent', async () => {
      // This is the always-open form's whole path: no order in hand, so the most
      // recent one is what they are talking about.
      await service.create({ rating: 4 }, USER);

      const args = prisma.printOrder.findFirst.mock.calls[0][0];
      expect(args.where).toEqual({ userId: 4 });
      expect(args.orderBy).toEqual({ id: 'desc' });
      expect(prisma.feedback.create.mock.calls[0][0].data.printOrderId).toBe(
        77,
      );
    });

    it('stores feedback from a caller who has never ordered', async () => {
      // The row that would be lost if a missing order were an error — someone
      // who bounced off the product before their first print.
      prisma.printOrder.findFirst.mockResolvedValue(null);

      await service.create({ rating: 2, message: 'confusing' }, USER);

      expect(prisma.feedback.create.mock.calls[0][0].data).toEqual(
        expect.objectContaining({ printOrderId: null, message: 'confusing' }),
      );
    });

    it('stores feedback from a caller with no identity at all, unowned', async () => {
      const result = await service.create({ rating: 3 }, NOBODY);

      // No order lookup is even attempted: there is no identity to scope one to.
      expect(prisma.printOrder.findFirst).not.toHaveBeenCalled();
      expect(prisma.feedback.create.mock.calls[0][0].data).toEqual(
        expect.objectContaining({
          printOrderId: null,
          userId: null,
          anonId: null,
        }),
      );
      expect(result.id).toBe(1);
    });

    it('stamps ownership from @Owner(), clearing anonId for a signed-in caller', async () => {
      // Mirrors PrintOrderService.ownershipToStamp: a row must not carry two
      // identities, or the guest path becomes a second way to read it back.
      await service.create({ rating: 5 }, { userId: 4, anonId: GUEST.anonId });

      const { userId, anonId } = prisma.feedback.create.mock.calls[0][0].data;
      expect(userId).toBe(4);
      expect(anonId).toBeNull();
    });

    it('defaults tags to an empty array rather than undefined', async () => {
      // The column is a Postgres array and non-nullable; `undefined` would let
      // Prisma omit it, which is a different write from "no tags picked".
      await service.create({ rating: 5 }, USER);

      expect(prisma.feedback.create.mock.calls[0][0].data.tags).toEqual([]);
    });
  });

  describe('findAll', () => {
    it('never returns anonId, which is a bearer credential', async () => {
      // Holding an anonId *is* owning that guest's orders (guest-session.ts), so
      // it must not reach an admin screen, a log or a CSV export. Whether the
      // author was a guest is all the list needs to say.
      prisma.feedback.findMany.mockResolvedValue([
        {
          id: 1,
          rating: 2,
          message: null,
          tags: [],
          isFirstOrder: null,
          createdAt: new Date('2026-08-14T00:00:00Z'),
          userId: null,
          anonId: 'g'.repeat(43),
          user: null,
          printOrder: null,
        },
      ]);

      const result = await service.findAll({ page: 1, limit: 10 });

      expect(JSON.stringify(result)).not.toContain('g'.repeat(43));
      expect(result.data[0].isGuest).toBe(true);
    });

    it('paginates with the same meta shape as every other list endpoint', async () => {
      prisma.feedback.count.mockResolvedValue(25);

      const result = await service.findAll({ page: 3, limit: 10 });

      expect(prisma.feedback.findMany.mock.calls[0][0]).toEqual(
        expect.objectContaining({ skip: 20, take: 10 }),
      );
      expect(result.meta).toEqual({
        total: 25,
        page: 3,
        limit: 10,
        lastPage: 3,
      });
    });

    it('applies the rating filter to the count as well as the page', async () => {
      // Filtering only findMany gives a paginator that reports the unfiltered
      // total — pages that render empty and a lastPage nobody can reach.
      await service.findAll({ page: 1, limit: 10, rating: 1 });

      expect(prisma.feedback.findMany.mock.calls[0][0].where).toEqual({
        rating: 1,
      });
      expect(prisma.feedback.count.mock.calls[0][0].where).toEqual({
        rating: 1,
      });
    });
  });

  describe('summary', () => {
    it('reports a null average on an empty table rather than zero', async () => {
      // A 0 here renders as "everyone rates us zero stars", which is both
      // impossible (the scale starts at 1) and alarming on a fresh deploy.
      const result = await service.summary();

      expect(result.averageRating).toBeNull();
      expect(result.total).toBe(0);
    });

    it('rounds the average to two decimals', async () => {
      prisma.feedback.aggregate.mockResolvedValue({
        _avg: { rating: 4.333333333333333 },
        _count: { _all: 3 },
      });

      const result = await service.summary();

      expect(result.averageRating).toBe(4.33);
    });

    it('flattens the ratings histogram out of Prisma _count shape', async () => {
      prisma.feedback.groupBy.mockResolvedValue([
        { rating: 1, _count: { _all: 2 } },
        { rating: 5, _count: { _all: 9 } },
      ]);

      const result = await service.summary();

      expect(result.byRating).toEqual([
        { rating: 1, count: 2 },
        { rating: 5, count: 9 },
      ]);
    });
  });
});

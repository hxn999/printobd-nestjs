import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { OwnerContext } from 'src/common/owner-context';
import { Prisma, FeedbackTag } from 'src/generated/prisma/client';
import { CreateFeedbackDto } from './dto/create-feedback.dto';
import { ListFeedbackDto } from './dto/list-feedback.dto';

/** One row of the summary's tag histogram, as Postgres returns it. */
type TagCountRow = { tag: FeedbackTag; count: number };

@Injectable()
export class FeedbackService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Owner scoping for the *order lookup*. Same shape as
   * PrintOrderService.ownerFilter — an authenticated caller matches on `userId`,
   * a guest matches only unclaimed orders carrying their `anonId`, and a
   * presented `anonId` is ignored once `userId` is present.
   *
   * The one deliberate difference: no identity at all returns `null` instead of
   * throwing. Everywhere else that is an attempt to read somebody's orders with
   * no claim to them, so it is a refusal. Here it is just someone who has never
   * ordered filling in the form on the site, and the whole point of this feature
   * is that their answer gets kept.
   */
  private ownerFilter(owner: OwnerContext): Prisma.PrintOrderWhereInput | null {
    if (owner.userId) {
      return { userId: owner.userId };
    }
    if (owner.anonId) {
      return { userId: null, anonId: owner.anonId };
    }
    return null;
  }

  /**
   * Which order this feedback is about.
   *
   * An explicit id is verified against the caller's own orders before it is
   * trusted — a client that could name any order id could attach a one-star
   * review to a stranger's. A missing id is not an error: the always-open form
   * has no order in hand, so the newest one the caller owns is the one they are
   * almost certainly talking about.
   */
  private async resolveOrderId(
    dto: CreateFeedbackDto,
    owner: OwnerContext,
  ): Promise<number | null> {
    const where = this.ownerFilter(owner);

    if (dto.printOrderId !== undefined) {
      // 404 rather than 403 on a foreign id: a 403 would confirm the row
      // exists, which is exactly what the caller was fishing for. Same rule as
      // PrintOrderService.findOne.
      if (!where) {
        throw new NotFoundException(`PrintOrder ${dto.printOrderId} not found`);
      }

      const order = await this.prisma.printOrder.findFirst({
        where: { id: dto.printOrderId, ...where },
        select: { id: true },
      });

      if (!order) {
        throw new NotFoundException(`PrintOrder ${dto.printOrderId} not found`);
      }

      return order.id;
    }

    if (!where) return null;

    const latest = await this.prisma.printOrder.findFirst({
      where,
      orderBy: { id: 'desc' },
      select: { id: true },
    });

    return latest?.id ?? null;
  }

  /**
   * Record a submission. Never rejects for want of an order — see
   * `resolveOrderId` and the comments on the model.
   */
  async create(dto: CreateFeedbackDto, owner: OwnerContext) {
    const printOrderId = await this.resolveOrderId(dto, owner);

    return this.prisma.feedback.create({
      data: {
        rating: dto.rating,
        message: dto.message ?? null,
        tags: dto.tags ?? [],
        isFirstOrder: dto.isFirstOrder ?? null,
        printOrderId,
        // From the guard-verified identity, never from the body. An
        // authenticated caller wins and clears `anonId`, mirroring
        // PrintOrderService.ownershipToStamp, so a client cannot put a second
        // identity on the row.
        userId: owner.userId ?? null,
        anonId: owner.userId ? null : (owner.anonId ?? null),
      },
      select: {
        id: true,
        rating: true,
        message: true,
        tags: true,
        printOrderId: true,
        isFirstOrder: true,
        createdAt: true,
      },
    });
  }

  /**
   * The admin listing, newest first. Cross-tenant — every customer's feedback —
   * which is why it sits behind `FEEDBACK_READ`.
   *
   * Carries the order's serial number rather than only its row id: `serialNo` is
   * what a counter conversation about a complaint actually uses.
   */
  async findAll(query: ListFeedbackDto) {
    const { page = 1, limit = 10, rating } = query;
    const skip = (page - 1) * limit;
    const where: Prisma.FeedbackWhereInput =
      rating === undefined ? {} : { rating };

    const [data, total] = await Promise.all([
      this.prisma.feedback.findMany({
        where,
        skip,
        take: limit,
        orderBy: { id: 'desc' },
        include: {
          user: { select: { id: true, fullName: true, email: true } },
          printOrder: {
            select: { id: true, name: true, serialNo: true, printerId: true },
          },
        },
      }),
      this.prisma.feedback.count({ where }),
    ]);

    return {
      data: data.map((row) => ({
        id: row.id,
        rating: row.rating,
        message: row.message,
        tags: row.tags,
        isFirstOrder: row.isFirstOrder,
        createdAt: row.createdAt,
        // `anonId` is a bearer credential — holding it *is* owning the orders
        // (guest-session.ts) — so it never leaves the database, not even to an
        // admin. Whether the author was a guest is all this list needs to say.
        isGuest: row.userId === null,
        user: row.user,
        printOrder: row.printOrder,
      })),
      meta: {
        total,
        page,
        limit,
        lastPage: Math.ceil(total / limit),
      },
    };
  }

  /**
   * The part that is actually worth reading: how people rate us, and what they
   * pick when asked why.
   *
   * Tag counts come from a raw `unnest` because `tags` is a Postgres array and
   * Prisma's `groupBy` cannot group by the elements of one. Counting in the
   * database rather than pulling every row and tallying in Node keeps this a
   * constant-size response as the table grows.
   */
  async summary() {
    const [totals, byRating, byTag] = await Promise.all([
      this.prisma.feedback.aggregate({
        _avg: { rating: true },
        _count: { _all: true },
      }),
      this.prisma.feedback.groupBy({
        by: ['rating'],
        _count: { _all: true },
        orderBy: { rating: 'asc' },
      }),
      // count(*) is a bigint and JSON.stringify throws on one, so cast in SQL.
      this.prisma.$queryRaw<TagCountRow[]>`
        SELECT unnest("tags") AS tag, count(*)::int AS count
        FROM "Feedback"
        GROUP BY 1
        ORDER BY count DESC, tag ASC
      `,
    ]);

    return {
      total: totals._count._all,
      // null when there is nothing to average — an honest "no data yet" rather
      // than a zero that reads as unanimous one-star.
      averageRating:
        totals._avg.rating === null
          ? null
          : Math.round(totals._avg.rating * 100) / 100,
      byRating: byRating.map((row) => ({
        rating: row.rating,
        count: row._count._all,
      })),
      byTag,
    };
  }
}

import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma } from 'src/generated/prisma/client';
import { OwnerContext } from 'src/common/owner-context';

/** Hard ceiling on page size so `?limit=1000000` cannot dump the table. */
const MAX_PAGE_SIZE = 100;

/**
 * A `Print` carries the settings and the *price* of one file inside an order,
 * and joins to the document itself. It has no owner column of its own — the
 * owner is the parent `PrintOrder`, so every scoped query below reaches through
 * `printOrder` rather than trusting anything on the row.
 *
 * The fileProcess join is deliberately narrow: never `fileKey`/`fileUrl`. The
 * only way to read bytes stays `GET /file-process/:id/download-url`, which
 * authorises before it signs.
 */
const PRINT_SELECT = {
  id: true,
  printOrderId: true,
  fileProcessId: true,
  name: true,
  copies: true,
  sides: true,
  printColor: true,
  printPages: true,
  pageRange: true,
  pagesPerSlide: true,
  cost: true,
  fileProcess: {
    select: {
      id: true,
      fileName: true,
      status: true,
      totalPages: true,
    },
  },
} satisfies Prisma.PrintSelect;

@Injectable()
export class PrintService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Owner scoping, resolved through the parent order. Mirrors
   * FileProcessService.ownerFilter: an authenticated caller matches on `userId`;
   * a guest matches only unclaimed orders carrying their `anonId`, so a guest who
   * learns an anonId cannot reach orders since claimed by an account. No identity
   * at all is a refusal — there is no code path here that runs unfiltered.
   */
  private ownerFilter(owner: OwnerContext): Prisma.PrintWhereInput {
    if (owner.userId) {
      return { printOrder: { userId: owner.userId } };
    }
    if (owner.anonId) {
      return { printOrder: { userId: null, anonId: owner.anonId } };
    }
    throw new ForbiddenException(
      'Sign in or supply an anonId to access prints',
    );
  }

  /**
   * The shop fulfilling the job needs the print settings, and only once the
   * order is paid. Same clause as PrintOrderService.findPrinterOrders and
   * FileProcessService.isPrinterForFile, so the three cannot drift apart.
   */
  private printerFilter(userId: number): Prisma.PrintWhereInput {
    return {
      printOrder: {
        printer: { connectedUserId: userId },
        payments: { some: { status: 'SUCCESS' } },
      },
    };
  }

  /** Everything a caller may legitimately see: their own, plus what they print. */
  private visibleFilter(owner: OwnerContext): Prisma.PrintWhereInput {
    const clauses: Prisma.PrintWhereInput[] = [this.ownerFilter(owner)];
    if (owner.userId) {
      clauses.push(this.printerFilter(owner.userId));
    }
    return clauses.length === 1 ? clauses[0] : { OR: clauses };
  }

  private clampPaging(page: number, limit: number) {
    const safePage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
    const safeLimit =
      Number.isFinite(limit) && limit > 0
        ? Math.min(Math.floor(limit), MAX_PAGE_SIZE)
        : 10;
    return { safePage, safeLimit, skip: (safePage - 1) * safeLimit };
  }

  /**
   * Unscoped, cross-tenant listing — administrative only. The caller must hold
   * `PRINT_READ`; see PrintController.
   */
  async findAll(page: number = 1, limit: number = 10) {
    const { safePage, safeLimit, skip } = this.clampPaging(page, limit);

    const [data, total] = await Promise.all([
      this.prisma.print.findMany({
        skip,
        take: safeLimit,
        select: PRINT_SELECT,
        orderBy: { id: 'desc' },
      }),
      this.prisma.print.count(),
    ]);

    return {
      data,
      meta: {
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.ceil(total / safeLimit),
      },
    };
  }

  /** Owner-scoped listing — the caller's own prints. */
  async findMine(owner: OwnerContext, page: number = 1, limit: number = 10) {
    const { safePage, safeLimit, skip } = this.clampPaging(page, limit);
    const where = this.ownerFilter(owner);

    const [data, total] = await Promise.all([
      this.prisma.print.findMany({
        where,
        skip,
        take: safeLimit,
        select: PRINT_SELECT,
        orderBy: { id: 'desc' },
      }),
      this.prisma.print.count({ where }),
    ]);

    return {
      data,
      meta: {
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.ceil(total / safeLimit),
      },
    };
  }

  async findOne(id: number, owner: OwnerContext) {
    const record = await this.prisma.print.findFirst({
      where: { id, ...this.visibleFilter(owner) },
      select: PRINT_SELECT,
    });

    // 404 rather than 403 on a foreign id: a 403 would confirm the row exists.
    if (!record) {
      throw new NotFoundException(`Print ${id} not found`);
    }
    return record;
  }
}

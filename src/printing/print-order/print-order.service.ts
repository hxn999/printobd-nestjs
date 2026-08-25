import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  BANNER_SHEETS,
  calculateCostWithCoverages,
  CostBreakdown,
  explainCostWithCoverages,
  ResolvedRateCard,
  sheetsForPrint,
} from 'src/lib/cost';
import { PricingService } from 'src/printing/pricing/pricing.service';
import { CreatePrintOrderDto } from './dto/create-print-order.dto';
import {
  ABANDONED_AFTER_MS,
  PaymentsService,
} from 'src/payments/payments.service';
import { BulkUpdateOrderStatusDto } from './dto/update-order-status.dto';
import { ForbiddenException } from '@nestjs/common';
import { Prisma } from 'src/generated/prisma/client';
import { OwnerContext } from 'src/common/owner-context';
import { ReportProgressDto } from './dto/report-progress.dto';
import { DeviceIdentityService } from 'src/devices/device-identity.service';
import { CacheService } from 'src/lib/cache/cache.service';
import { CACHE_TTL_SECONDS } from 'src/lib/cache/cache.constants';

/** Hard ceiling on page size so `?limit=1000000` cannot dump the table. */
const MAX_PAGE_SIZE = 100;

/**
 * Forward-only order lifecycle. A printer may move an order along it, never
 * back: re-opening a `SENT` order as `RECEIVED` would put a fulfilled job back
 * in the queue, and there is no legitimate reason for a shop to do that. Equal
 * ranks are allowed so a retried batch is idempotent rather than a 403.
 *
 * `AWAITING_PAYMENT` is rank 0 and unreachable as a *target* — the DTO enum has
 * no such member (#5) — so it appears here only as a starting point, and
 * `updateStatuses` refuses those orders outright before this is consulted.
 */
/**
 * The only payment fields that leave this API.
 *
 * `payments: true` used to be passed to every order query, which returned the
 * whole `payment_transaction` row: `initResponse`, `callbackPayload`,
 * `validationResponse`, `gatewayPageUrl`, `cardType`, `riskLevel`,
 * `bankTranId`. Those are raw gateway blobs — they carry the customer's contact
 * details, aamarPay's risk scoring, and a *live payment URL* — and
 * `findPrinterOrders` handed them to the shop, three lines below the comment
 * explaining why the nested `fileProcess` is narrowed to two columns. Same
 * reasoning, same rule: a caller gets the facts about the payment, never the
 * gateway's record of it.
 *
 * Mirrors `PRINT_SELECT` in print.service.ts. Add a field here only if a client
 * genuinely needs it, and never one of the four Json columns.
 */
const PAYMENT_SUMMARY_SELECT = {
  id: true,
  status: true,
  amount: true,
  currency: true,
  paidAt: true,
  createdAt: true,
} satisfies Prisma.PaymentTransactionSelect;

/**
 * The processing facts about an upload, for the admin order breakdown.
 *
 * `select`, not `include`, and for the reason stated at `loadPrinterOrdersPage`:
 * an `include` carries `fileKey`, `fileUrl` and `printableKey`, and an R2 object
 * key must never leave this API. `GET /file-process/:id/download-url` is the
 * only sanctioned path to the bytes and it re-authorises before it signs.
 *
 * `inkCoveragePct` is the field this whole route exists for — it is the input
 * that decides which rate tier every printed side is billed at, and until now it
 * was reachable from no admin-scoped route at all.
 */
const ADMIN_FILE_PROCESS_SELECT = {
  id: true,
  jobId: true,
  fileName: true,
  status: true,
  totalPages: true,
  inkCoveragePct: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.FileProcessSelect;

const STATUS_RANK: Record<string, number> = {
  AWAITING_PAYMENT: 0,
  RECEIVED: 1,
  PRINTED: 2,
  SENT: 3,
};

/**
 * The statuses an order may legitimately be in for `target` to be a forward (or
 * idempotent) move — i.e. every rank at or below the target, minus
 * `AWAITING_PAYMENT`.
 *
 * Written as a `where` clause rather than a comparison so the rule is enforced
 * by the write itself and cannot go stale between the read and the update
 * (#9). Excluding rank 0 is what keeps an unpaid order unfulfillable here, the
 * same rule `updateStatuses` refuses on up front for a better message.
 */
function reachableFrom(target: string): string[] {
  // An unrecognised target matches nothing, so the write refuses rather than
  // guessing. The DTO enum makes this unreachable; it is here so that stays true
  // if someone calls this from somewhere else.
  const ceiling = STATUS_RANK[target] ?? 0;

  return Object.entries(STATUS_RANK)
    .filter(([, rank]) => rank > 0 && rank <= ceiling)
    .map(([status]) => status);
}

@Injectable()
export class PrintOrderService {
  private readonly logger = new Logger(PrintOrderService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly paymentsService: PaymentsService,
    private readonly deviceIdentity: DeviceIdentityService,
    private readonly pricingService: PricingService,
    private readonly cache: CacheService,
  ) {}

  /**
   * Retires every cached page of one printer's queue.
   *
   * Called after each write that can change what work a shop is holding. The
   * hazard this exists for is specific and expensive: if a shop marks a job
   * PRINTED and the next poll still lists it, the shop reprints it — real
   * paper, real money, an annoyed customer. The 10s TTL alone would leave a
   * window for exactly that, so freshness here comes from the bump and the TTL
   * is only the backstop for a bump that never landed.
   *
   * Always call this AFTER the transaction commits. Inside it, a rollback
   * would invalidate for nothing, and — worse — a concurrent poll could
   * repopulate the cache from the pre-commit snapshot and pin the stale list
   * for a full TTL.
   */
  private async invalidateQueue(printerId: number): Promise<void> {
    await this.cache.invalidate('queue', printerId);
  }

  /**
   * Owner scoping. Mirrors FileProcessService.ownerFilter and
   * PrintService.ownerFilter — an authenticated caller matches on `userId`, a
   * guest matches only *unclaimed* orders carrying their `anonId`, and no
   * identity at all is a refusal rather than an unfiltered query.
   *
   * A presented `anonId` is deliberately ignored once `userId` is present. It
   * is not needed: `ownershipToStamp` gives an authenticated caller's rows a
   * `userId`, so a signed-in user never owns a guest row, and anything from
   * before they signed in was rewritten by GuestClaimService at login. Honouring
   * it here would only widen what a stolen guest cookie reaches.
   */
  private ownerFilter(owner: OwnerContext): Prisma.PrintOrderWhereInput {
    if (owner.userId) {
      return { userId: owner.userId };
    }
    if (owner.anonId) {
      return { userId: null, anonId: owner.anonId };
    }
    throw new ForbiddenException('Sign in to access orders');
  }

  /**
   * The owner columns to stamp on a new order. An authenticated caller wins and
   * clears `anonId`, so a client cannot put a second identity on the row and
   * later read it back through the guest path.
   */
  private ownershipToStamp(owner: OwnerContext) {
    if (owner.userId) {
      return { userId: owner.userId, anonId: null };
    }
    if (owner.anonId) {
      return { userId: null, anonId: owner.anonId };
    }
    throw new ForbiddenException('Sign in to place an order');
  }

  /** Everything a caller may see: their own orders, plus what they print. */
  private visibleFilter(owner: OwnerContext): Prisma.PrintOrderWhereInput {
    const mine = this.ownerFilter(owner);
    if (!owner.userId) {
      return mine;
    }
    // Same clause as findPrinterOrders / FileProcessService.isPrinterForFile:
    // a shop sees an order only once it is actually paid.
    return {
      OR: [
        mine,
        {
          printer: { connectedUserId: owner.userId },
          payments: { some: { status: 'SUCCESS' } },
        },
      ],
    };
  }

  private clampPaging(page: number, limit: number) {
    const safePage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
    const safeLimit =
      Number.isFinite(limit) && limit > 0
        ? Math.min(Math.floor(limit), MAX_PAGE_SIZE)
        : 10;
    return { safePage, safeLimit, skip: (safePage - 1) * safeLimit };
  }

  async create(dto: CreatePrintOrderDto, owner: OwnerContext) {
    // Refuse an ownerless order before doing any work. `dto` has no userId /
    // anonId to fall back on any more — see the DTO docblock (#7).
    const ownership = this.ownershipToStamp(owner);

    // ─── 0. The printer must exist and be able to fulfil the order ────────────
    // Unscoped by design — printers are a public catalogue — but validated here
    // rather than left to the FK: an unknown `printerId` used to surface as a
    // Prisma P2003 out of the transaction below, i.e. a 500 on attacker-chosen
    // input, and only *after* the file lookup and pricing had already run.
    const printer = await this.prisma.printer.findUnique({
      where: { id: dto.printerId },
      select: {
        id: true,
        connectedUserId: true,
        state: true,
        storedPlainPages: true,
        minPlainPageThreshold: true,
        storedPlainPagesC1: true,
        storedPlainPagesC2: true,
        storedBannerPages: true,
        minBannerPageThreshold: true,
      },
    });

    if (!printer) {
      throw new NotFoundException(`Printer ${dto.printerId} not found`);
    }

    // The operator's own switch, checked before everything below it. A shop that
    // has deliberately closed should be told so, rather than being reported as
    // having no operator (incidental) or as low on paper (true, but not the
    // reason) — and this costs nothing to evaluate.
    if (printer.state !== 'ONLINE') {
      throw new BadRequestException(
        printer.state === 'DRAINING'
          ? `Printer ${dto.printerId} is not accepting new orders right now. ` +
            `It is finishing the jobs already in its queue — please try again ` +
            `later, or choose another printing point.`
          : `Printer ${dto.printerId} is out of service. Please choose another ` +
            `printing point.`,
      );
    }

    // No connected operator means nobody can ever see this order
    // (findPrinterOrders and updateStatuses both key off `connectedUserId`), so
    // accepting it would take the customer's money for a job that cannot be
    // fulfilled or even cancelled by a shop. This is what "inactive printer"
    // means in the current schema — there is no `isActive` column.
    if (printer.connectedUserId === null) {
      throw new BadRequestException(
        `Printer ${dto.printerId} is not currently accepting orders`,
      );
    }

    // ─── 1. Fetch & validate all FileProcess records ──────────────────────────
    const fileProcessIds = [...new Set(dto.prints.map((p) => p.fileProcessId))];

    // `Print.fileProcessId` is `@unique` in the schema, so one upload can back
    // exactly one print — ever. Listing a file twice used to reach the DB and
    // come back as a P2002 (a 500); it is a 400 with a readable reason now.
    if (fileProcessIds.length !== dto.prints.length) {
      throw new BadRequestException(
        'Each uploaded file may appear only once in an order. Upload the file again to print a second variant of it.',
      );
    }

    // Owner-scoped: a caller may only build an order out of *their own* uploads.
    // Unscoped, this took another user's fileProcessId happily — and #4's narrow
    // select notwithstanding, the resulting order carried their page count, their
    // price and a printer-side path to their document.
    const fileProcesses = await this.prisma.fileProcess.findMany({
      where: {
        id: { in: fileProcessIds },
        ...(ownership.userId
          ? { userId: ownership.userId }
          : { userId: null, anonId: ownership.anonId }),
      },
    });

    if (fileProcesses.length !== fileProcessIds.length) {
      const foundIds = fileProcesses.map((fp) => fp.id);
      const missing = fileProcessIds.filter((id) => !foundIds.includes(id));
      // Deliberately the same message whether the row is absent or belongs to
      // someone else: a distinct 403 would confirm the id exists.
      throw new NotFoundException(
        `FileProcess records not found: ${missing.join(', ')}`,
      );
    }

    // Index by id for quick lookup
    const fpMap = new Map(fileProcesses.map((fp) => [fp.id, fp]));

    // Check if all files are done processing
    const notDone = fileProcesses.filter((fp) => fp.status !== 'DONE');
    if (notDone.length > 0) {
      throw new BadRequestException('file is still processing');
    }

    // Same `@unique` as above, across orders rather than within one: a file that
    // already backs a print cannot back another. Caught here so it is a 400
    // rather than a P2002 escaping the transaction as a 500.
    const alreadyPrinted = await this.prisma.print.findMany({
      where: { fileProcessId: { in: fileProcessIds } },
      select: { fileProcessId: true },
    });
    if (alreadyPrinted.length > 0) {
      throw new BadRequestException(
        `These files are already part of an order: ${alreadyPrinted
          .map((p) => p.fileProcessId)
          .join(', ')}. Upload again to order another copy.`,
      );
    }

    // ─── 2. Calculate cost per print ──────────────────────────────────────────
    // Read once, outside the map. Prices are editable at runtime now, so
    // fetching per line item would let a card activated mid-request price half
    // an order at the old rates and half at the new — and the order would carry
    // a single `rateCardId` that explained neither.
    const rateCard = await this.pricingService.getActiveCard();

    let totalCost = 0;
    const printsWithCost = dto.prints.map((p) => {
      const fp = fpMap.get(p.fileProcessId)!;

      const cost = calculateCostWithCoverages({
        totalPages: fp.totalPages,
        copies: p.copies ?? 1,
        sides: p.sides ?? 'SINGLE_SIDED',
        printColor: p.printColor ?? 'B_W',
        printPages: p.printPages ?? 'ALL',
        pagesPerSlide: p.pagesPerSlide ?? 1,
        pageRange: p.pageRange ?? null,
        coverages: fp.inkCoveragePct,
        rateCard,
      });

      totalCost += cost;
      return { ...p, cost: Math.round(cost) };
    });

    // Sum the *rounded* per-print costs — those are the values that get
    // persisted, and PaymentsService prices the order off the persisted rows.
    // Summing the unrounded costs instead would drift from the charged amount
    // by a fraction of a Tk per print and trip the cross-check below.
    const totalWithFee =
      printsWithCost.reduce((sum, p) => sum + p.cost, 0) + rateCard.platformFee;

    this.logger.log(
      `Calculated total cost: ${totalWithFee - rateCard.platformFee} Tk + ${rateCard.platformFee} Tk platform fee = ${totalWithFee} Tk for ${dto.prints.length} print(s) (unrounded ${totalCost} Tk, rate card #${rateCard.id})`,
    );

    // ─── 3. The printer must be holding enough paper to finish this ───────────
    // After pricing, because both walk the same resolved line-item options and
    // an unpriceable job should fail as unpriceable, not as out of paper.
    const { plainSheetsRequired, bannerSheetsRequired } =
      await this.assertPaperAvailable(
        printer,
        dto,
        new Map([...fpMap].map(([id, fp]) => [id, fp.totalPages])),
      );

    // ─── 4. Atomically create PrintOrder + all Prints ─────────────────────────
    // The `alreadyPrinted` check above reads and this writes, so two concurrent
    // orders naming the same `fileProcessId` both pass it and one lands on the
    // `@unique` — which escaped as a raw P2002 and a 500, on exactly the case
    // that check exists to turn into a readable 400 (#9). The check stays: it
    // names every offending file, which the constraint cannot.
    const order = await this.createOrderRows(
      ownership,
      dto,
      printsWithCost,
      rateCard,
      plainSheetsRequired,
      bannerSheetsRequired,
    );

    this.logger.log(
      `PrintOrder #${order.id} created with ${order.prints.length} print(s)`,
    );

    // ─── 5. Initiate aamarPay payment session using PaymentsService ───────────────────────────────
    let paymentData: any = null;
    try {
      paymentData = await this.paymentsService.createPaymentSession({
        owner,
        printOrderId: order.id,
        // Not the charged amount — PaymentsService recomputes that from the
        // persisted order. This is the cross-check: if the two disagree the
        // session is refused rather than either number being trusted.
        expectedAmount: totalWithFee,
        kind: 'ONE_TIME',
        gateway: 'AAMARPAY',
        customerInfo: await this.customerInfoFor(owner, dto.name),
      });
      this.logger.log(
        `Payment session initiated for order #${order.id}, tran_id: ${paymentData?.tran_id}`,
      );
    } catch (error) {
      // The order row deliberately SURVIVES a failed payment session. It is in
      // AWAITING_PAYMENT, which is unfulfillable by construction (#5) and
      // invisible to every printer path, so leaving it costs nothing and keeps
      // the record of what the customer tried to buy. Deleting it here would
      // also mean a compensating write on the failure path of a write we did
      // not make — the sort of cleanup that goes wrong under concurrency.
      // `DELETE /print-order/:id` is how the customer walks away from it (#4).
      this.logger.error(
        `Failed to initiate payment for order #${order.id}: ${error.message}`,
      );

      // A 400 said "your request was bad" for every cause, including aamarPay
      // being down — so a client could not tell "fix this and resubmit" from
      // "retry in a minute" (#10). Our own refusals are already typed; anything
      // else is the gateway's fault, not the caller's.
      if (error instanceof BadRequestException) {
        throw error;
      }
      throw new ServiceUnavailableException(
        'The payment gateway is not reachable right now. Your order was saved; please retry payment.',
      );
    }

    // ─── 6. Return summary ────────────────────────────────────────────────────
    return {
      orderId: order.id,
      paymentId: paymentData.payment_id,
      tranId: paymentData.tran_id,
      gateway_url: paymentData.gateway_page_url,
    };
  }

  /**
   * Refuse the order unless the printer can finish it and still hold its
   * reserve — on *both* pools, plain pages and blue banner pages — and return
   * the sheets it will consume from each.
   *
   * Availability is not simply `storedPlainPages`/`storedBannerPages`. An order
   * that is paid but not yet printed has already claimed its paper — it just
   * has not taken it out of the tray. Counting only the stored figure would let
   * ten orders arrive in a minute, each see a full tray, each be accepted, and
   * nine of them stall at OUT_OF_PAPER having already taken the customer's
   * money. So the sum below subtracts what is already committed, per pool:
   *
   *     available = storedXPages - (sheets owed by orders not yet deducted)
   *
   * `AWAITING_PAYMENT` is deliberately excluded from that sum. Those orders are
   * unfulfillable by construction and most of them are abandoned checkouts;
   * letting one hold paper hostage would take a shop offline for nothing.
   *
   * Known and accepted: this reads and `createOrderRows` writes, so two orders
   * placed in the same instant can both pass against the same last sheets. The
   * window is small and the failure mode is a job that waits for a refill —
   * not a mischarge — which is the same trade the `alreadyPrinted` pre-check
   * above makes. A `SELECT ... FOR UPDATE` on the printer row would close it and
   * serialise every order on a shop behind one lock, which is a worse outcome
   * than an occasional over-commit.
   */
  private async assertPaperAvailable(
    printer: {
      id: number;
      storedPlainPages: number;
      minPlainPageThreshold: number;
      storedPlainPagesC1: number;
      storedPlainPagesC2: number;
      storedBannerPages: number;
      minBannerPageThreshold: number;
    },
    dto: CreatePrintOrderDto,
    totalPagesById: Map<number, number>,
  ): Promise<{ plainSheetsRequired: number; bannerSheetsRequired: number }> {
    // Same defaults as pricing and as the persisted rows — a line item that
    // omits `sides` is single-sided everywhere or nowhere.
    const plainSheetsRequired = dto.prints.reduce(
      (sum, p) =>
        sum +
        sheetsForPrint({
          totalPages: totalPagesById.get(p.fileProcessId)!,
          copies: p.copies ?? 1,
          sides: p.sides ?? 'SINGLE_SIDED',
          printPages: p.printPages ?? 'ALL',
          pagesPerSlide: p.pagesPerSlide ?? 1,
          pageRange: p.pageRange ?? null,
        }),
      0,
    );
    // Every order draws exactly one banner sheet, however many files it names.
    const bannerSheetsRequired = BANNER_SHEETS;

    const owed = await this.prisma.printOrder.aggregate({
      where: {
        printerId: printer.id,
        status: { in: ['RECEIVED', 'PRINTED', 'SENT'] },
        paperDeductedAt: null,
      },
      _sum: {
        plainSheetsRequired: true,
        bannerSheetsRequired: true,
        plainSheetsConsumed: true,
      },
    });

    // Plain paper is now deducted chunk by chunk as it prints, so an order in
    // flight has usually had part of its stock taken already. Those sheets are
    // gone from the cassette counts below and must not also be counted as
    // still owed, or a half-printed order would be charged for twice over.
    //
    // SUM(required) - SUM(consumed) is the same number as SUM(required -
    // consumed), and Prisma's aggregate can express the former.
    const plainCommitted =
      (owed._sum.plainSheetsRequired ?? 0) - (owed._sum.plainSheetsConsumed ?? 0);
    // Both cassettes, because admission is a question about the machine, not
    // about which tray a given chunk will come from.
    const plainStock =
      printer.storedPlainPagesC1 + printer.storedPlainPagesC2;
    const plainAvailable = plainStock - plainCommitted;
    const plainSpare = plainAvailable - printer.minPlainPageThreshold;

    if (plainSheetsRequired > plainSpare) {
      // Names the shortfall rather than saying "out of paper": the customer can
      // see that a smaller job would go through, and the shop can see how much
      // to load. `plainSpare` is clamped at 0 in the message because a negative
      // number here means the tray is already below its reserve, which is a
      // fact about the printer, not about this order.
      throw new BadRequestException(
        `Printer ${printer.id} does not have enough plain paper for this ` +
          `order (needs ${plainSheetsRequired} sheet${plainSheetsRequired === 1 ? '' : 's'}, ` +
          `${Math.max(plainSpare, 0)} available above its ` +
          `${printer.minPlainPageThreshold}-sheet reserve). Please try a ` +
          `smaller job or another printing point.`,
      );
    }

    const bannerCommitted = owed._sum.bannerSheetsRequired ?? 0;
    const bannerAvailable = printer.storedBannerPages - bannerCommitted;
    const bannerSpare = bannerAvailable - printer.minBannerPageThreshold;

    if (bannerSheetsRequired > bannerSpare) {
      throw new BadRequestException(
        `Printer ${printer.id} does not have enough blue banner paper for ` +
          `this order (needs ${bannerSheetsRequired} sheet, ` +
          `${Math.max(bannerSpare, 0)} available above its ` +
          `${printer.minBannerPageThreshold}-sheet reserve). Please choose ` +
          `another printing point.`,
      );
    }

    return { plainSheetsRequired, bannerSheetsRequired };
  }

  /**
   * The order + its line items, with the unique-violation race turned back into
   * the 400 the pre-check would have given (#9).
   */
  private async createOrderRows(
    ownership: ReturnType<PrintOrderService['ownershipToStamp']>,
    dto: CreatePrintOrderDto,
    printsWithCost: Array<CreatePrintOrderDto['prints'][number] & { cost: number }>,
    rateCard: ResolvedRateCard,
    plainSheetsRequired: number,
    bannerSheetsRequired: number,
  ) {
    try {
      return await this.createOrderTransaction(
        ownership,
        dto,
        printsWithCost,
        rateCard,
        plainSheetsRequired,
        bannerSheetsRequired,
      );
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new BadRequestException(
          'One of these files was added to another order at the same moment. Refresh and try again.',
        );
      }
      throw err;
    }
  }

  private async createOrderTransaction(
    ownership: ReturnType<PrintOrderService['ownershipToStamp']>,
    dto: CreatePrintOrderDto,
    printsWithCost: Array<CreatePrintOrderDto['prints'][number] & { cost: number }>,
    rateCard: ResolvedRateCard,
    plainSheetsRequired: number,
    bannerSheetsRequired: number,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const createdOrder = await tx.printOrder.create({
        data: {
          // From the session, never the body (#7).
          ...ownership,
          printerId: dto.printerId,
          name: dto.name,
          // Born unfulfillable. Only PaymentsService.validateAndFinalize may
          // promote this to RECEIVED, and only after server-to-server
          // verification. Creating it as RECEIVED — the same state a paid order
          // reaches — meant a client that ignored `gateway_page_url` below got a
          // fulfillable order for free.
          status: 'AWAITING_PAYMENT',
          // Copied onto the order, not read back from the card at charge time:
          // PaymentsService reprices from these persisted rows, so a rate card
          // activated between checkout and callback cannot change what this
          // customer is asked to pay.
          platformFee: rateCard.platformFee,
          rateCardId: rateCard.id,
          // Frozen for the same reason as the fee above: these are the numbers
          // `updateStatuses` will subtract from the two trays, and they must be
          // the numbers the availability check accepted the order against.
          plainSheetsRequired,
          bannerSheetsRequired,
          prints: {
            create: printsWithCost.map((p) => ({
              fileProcessId: p.fileProcessId,
              name: p.name,
              copies: p.copies ?? 1,
              sides: p.sides ?? 'SINGLE_SIDED',
              printColor: p.printColor ?? 'B_W',
              printPages: p.printPages ?? 'ALL',
              pageRange: p.pageRange ?? null,
              pagesPerSlide: p.pagesPerSlide ?? 1,
              cost: p.cost,
            })),
          },
        },
        include: { prints: true },
      });

      return createdOrder;
    });
  }

  /**
   * What aamarPay is told about the payer.
   *
   * Every session used to carry `customer@printobd.com` / `01700000000`, so the
   * gateway's own risk scoring and its dispute records described the same
   * fictional person on every transaction, and there was no address to send a
   * receipt to (#10). A signed-in caller has both a real name and a real email
   * on their account; a guest has neither, and gets an honest placeholder rather
   * than one that looks like a real customer.
   *
   * `phone` stays a placeholder because `User` has no phone column. Removing it
   * is not an option — aamarPay rejects a session without one.
   */
  private async customerInfoFor(owner: OwnerContext, orderName: string) {
    const fallback = {
      name: orderName,
      email: 'guest@printobd.com',
      phone: '01700000000',
      address: 'Dhaka',
    };

    if (!owner.userId) {
      return fallback;
    }

    const user = await this.prisma.user.findUnique({
      where: { id: owner.userId },
      select: { email: true, fullName: true },
    });

    if (!user) {
      return fallback;
    }

    return {
      ...fallback,
      name: user.fullName || orderName,
      email: user.email,
    };
  }

  /**
   * Unscoped, cross-tenant listing — administrative only. The caller must hold
   * `PRINT_ORDER_READ`; see PrintOrderController.
   */
  async findAll(page: number = 1, limit: number = 10) {
    const { safePage, safeLimit, skip } = this.clampPaging(page, limit);

    const [data, total] = await Promise.all([
      this.prisma.printOrder.findMany({
        skip,
        take: safeLimit,
        include: {
          prints: true,
          payments: { select: PAYMENT_SUMMARY_SELECT },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.printOrder.count(),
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
    const record = await this.prisma.printOrder.findFirst({
      where: { id, ...this.visibleFilter(owner) },
      include: {
        prints: true,
        payments: { select: PAYMENT_SUMMARY_SELECT },
        // #7: the machine's own view of the job. The print client wrote this on
        // every tick and nothing read it, so a customer asking why their order
        // was taking so long — and a shop wanting to know whether the printer
        // had stopped — had no answer available anywhere but a SQL client.
        progress: true,
      },
    });

    // 404 rather than 403 on a foreign id: a 403 would confirm the row exists.
    if (!record) {
      throw new NotFoundException(`PrintOrder ${id} not found`);
    }
    return record;
  }

  /**
   * Everything about one order, for an operator who has to answer a question
   * about it — most often "why does this cost this much".
   *
   * Unscoped, cross-tenant, `PRINT_ORDER_READ`. It exists because `findOne`
   * above cannot serve this: that route is scoped to the owner (or the operator
   * of the printer fulfilling it), so an administrator looking at someone
   * else's order gets a 404. `findAll` returns the same order rows but without
   * the uploads behind them, so ink coverage — the input that decides the tier
   * every side is billed at — was reachable nowhere in the admin API.
   *
   * Three things are joined here that the listing does not carry:
   *
   * 1. the `fileProcess` behind each line item, narrowed to the processing
   *    facts — never `fileKey`/`fileUrl`/`printableKey`. The rule the rest of
   *    this file follows holds here too: an object key must not leave this API,
   *    and `GET /file-process/:id/download-url` stays the only way to bytes;
   * 2. the **order's own** rate card (`rateCardId`), not the active one. A
   *    published card is immutable and the order records which one priced it,
   *    so this stays correct after a price change — which is exactly when
   *    somebody asks;
   * 3. a per-side cost breakdown recomputed by `explainCostWithCoverages`, the
   *    same function whose `.total` charged the customer.
   *
   * The breakdown is an *explanation*, never the price: `Print.cost` is what was
   * charged and is returned untouched beside it. Where the two disagree —
   * a coverage array rewritten by a reprocess, a rate row edited on a draft that
   * was later activated — `matchesStoredCost` is false and the stored number
   * still wins. Silently rendering the recomputed figure as "the price" would
   * turn a display into a second, unauthoritative pricing engine.
   */
  async findOneForAdmin(id: number) {
    const order = await this.prisma.printOrder.findUnique({
      where: { id },
      include: {
        prints: {
          include: {
            fileProcess: { select: ADMIN_FILE_PROCESS_SELECT },
          },
          orderBy: { id: 'asc' },
        },
        payments: { select: PAYMENT_SUMMARY_SELECT },
        progress: true,
        printer: {
          select: {
            id: true,
            name: true,
            state: true,
            printingPoint: {
              select: {
                id: true,
                name: true,
                varsity: { select: { id: true, name: true } },
              },
            },
          },
        },
        user: { select: { id: true, email: true, fullName: true } },
      },
    });

    if (!order) {
      throw new NotFoundException(`PrintOrder ${id} not found`);
    }

    // One read for the whole order, not one per line item: every print on an
    // order was priced by the same card (see `create` — the card is fetched once,
    // outside the map, for exactly this reason).
    const rateCard = order.rateCardId
      ? await this.pricingService.getCardById(order.rateCardId)
      : null;

    const prints = order.prints.map((print) => {
      const { breakdown, reason } = this.explainPrintCost(print, rateCard);
      const recomputedCost = breakdown ? Math.round(breakdown.total) : null;

      return {
        ...print,
        breakdown,
        /** Why there is no breakdown, in words, when there is none. */
        breakdownUnavailableReason: reason,
        recomputedCost,
        matchesStoredCost:
          recomputedCost === null ? null : recomputedCost === print.cost,
      };
    });

    const printsCost = order.prints.reduce((sum, p) => sum + p.cost, 0);
    const recomputable = prints.every((p) => p.recomputedCost !== null);
    const recomputedPrintsCost = recomputable
      ? prints.reduce((sum, p) => sum + (p.recomputedCost ?? 0), 0)
      : null;

    return {
      ...order,
      prints,
      // The flattened card, plus the platform fee as the card states it *today*.
      // `order.platformFee` is the one that was charged; they differ only if the
      // card was somehow edited after activation, and seeing both is the point.
      rateCard,
      totals: {
        /** Summed, already-rounded `Print.cost` — what the line items cost. */
        printsCost,
        /** Frozen on the order at creation, not read back from the card. */
        platformFee: order.platformFee,
        total: printsCost + order.platformFee,
        recomputedPrintsCost,
        recomputedTotal:
          recomputedPrintsCost === null
            ? null
            : recomputedPrintsCost + order.platformFee,
        /** False means a stored price no longer follows from today's inputs. */
        matchesStored:
          recomputedPrintsCost === null
            ? null
            : recomputedPrintsCost === printsCost,
      },
      paper: {
        /** Frozen at placement; the tray is charged these, not a recount. */
        plainSheetsRequired: order.plainSheetsRequired,
        bannerSheetsRequired: order.bannerSheetsRequired,
        totalSheetsRequired:
          order.plainSheetsRequired + order.bannerSheetsRequired,
        /** Null while the order still owes its paper. */
        paperDeductedAt: order.paperDeductedAt,
      },
    };
  }

  /**
   * Re-derive one line item's price, or say why it cannot be.
   *
   * Every failure here is a *missing input*, not a bad request: the order was
   * priced successfully once, so anything unpriceable now is history the
   * database no longer holds intact. `explainCostWithCoverages` throws on those
   * — it is the checkout path's refusal to charge a wrong amount — and that
   * refusal must not become a 500 on a read-only admin screen, so it is caught
   * and reported as text next to the price that was actually charged.
   */
  private explainPrintCost(
    print: Prisma.PrintGetPayload<{
      include: { fileProcess: { select: typeof ADMIN_FILE_PROCESS_SELECT } };
    }>,
    rateCard: ResolvedRateCard | null,
  ): { breakdown: CostBreakdown | null; reason: string | null } {
    if (!rateCard) {
      return {
        breakdown: null,
        reason:
          'This order records no rate card, or the card it records no longer exists. ' +
          'Orders placed before pricing became dynamic carry no rateCardId.',
      };
    }
    if (!print.fileProcess) {
      return {
        breakdown: null,
        reason:
          'The upload behind this line item is no longer in the database.',
      };
    }

    try {
      return {
        breakdown: explainCostWithCoverages({
          totalPages: print.fileProcess.totalPages,
          copies: print.copies,
          sides: print.sides,
          printColor: print.printColor,
          printPages: print.printPages,
          pagesPerSlide: print.pagesPerSlide,
          pageRange: print.pageRange,
          coverages: print.fileProcess.inkCoveragePct,
          rateCard,
        }),
        reason: null,
      };
    } catch (error) {
      return {
        breakdown: null,
        reason: `Cannot be re-derived: ${(error as Error).message}`,
      };
    }
  }

  /**
   * Abandon an unpaid order and give its files back (#4).
   *
   * A failed or abandoned checkout used to be a dead end. The order row survives
   * a failed payment session on purpose, `Print.fileProcessId` is `@unique` so a
   * file backs exactly one print ever, and there was no route here to remove
   * either — so the customer's uploads were locked to an order they could not
   * reach, and starting over meant re-uploading and burning the 50/day quota.
   * `Print` cascades from `PrintOrder`, so deleting the order is what frees
   * them.
   *
   * Refused for anything that is not still awaiting payment, and for anything
   * with a live or successful transaction against it:
   *
   * - a `SUCCESS` payment means the money moved, and there is no refund path in
   *   this codebase — the order is owed to the customer, not theirs to delete;
   * - a `PENDING` session younger than `ABANDONED_AFTER_MS` is still payable at
   *   the gateway. `PaymentTransaction.printOrder` is `onDelete: SetNull`, so
   *   deleting underneath one would leave a transaction that can still settle
   *   SUCCESS with nothing to promote: money taken for an order that no longer
   *   exists. Past that deadline the session is dead by the same definition
   *   `PaymentsService` uses to cancel it.
   *
   * The row lock pairs with the one in `createPaymentSession`, so a cancel and
   * an init for the same order serialise rather than interleaving.
   */
  async cancel(id: number, owner: OwnerContext) {
    // Owner-scoped, not `visibleFilter`: the shop may fulfil an order, never
    // delete one. A foreign id 404s like everywhere else in this service.
    const where = { id, ...this.ownerFilter(owner) };

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "PrintOrder" WHERE id = ${id} FOR UPDATE`;

      const order = await tx.printOrder.findFirst({
        where,
        select: {
          id: true,
          status: true,
          prints: { select: { fileProcessId: true } },
          payments: { select: { status: true, createdAt: true } },
        },
      });

      if (!order) {
        throw new NotFoundException(`PrintOrder ${id} not found`);
      }

      // No queue-cache bump anywhere in this method, and this guard is why:
      // only an AWAITING_PAYMENT order can be cancelled, while the shop queue
      // is RECEIVED + a SUCCESS payment. A cancellable order was never in that
      // list, so there is nothing cached to retire.
      //
      // If this ever loosens to allow cancelling a paid order, that changes:
      // add `printerId` to the select above and call `invalidateQueue` after
      // the transaction, or a shop will keep being handed a killed job.
      if (order.status !== 'AWAITING_PAYMENT') {
        throw new BadRequestException(
          `Order ${id} has already been paid for and cannot be cancelled`,
        );
      }

      if (order.payments.some((p) => p.status === 'SUCCESS')) {
        throw new BadRequestException(
          `Order ${id} has a completed payment and cannot be cancelled`,
        );
      }

      const liveAfter = Date.now() - ABANDONED_AFTER_MS;
      const live = order.payments.some(
        (p) =>
          p.status === 'PENDING' && p.createdAt.getTime() > liveAfter,
      );

      if (live) {
        throw new BadRequestException(
          `Order ${id} has a payment session that is still open. Finish or ` +
            `abandon it, then try again.`,
        );
      }

      await tx.printOrder.delete({ where: { id } });

      this.logger.log(
        `PrintOrder #${id} cancelled; ${order.prints.length} file(s) released`,
      );

      return {
        success: true,
        // The client's cue to re-offer these rather than make the customer
        // upload again.
        releasedFileProcessIds: order.prints.map((p) => p.fileProcessId),
      };
    });
  }

  /**
   * The caller's own orders. Replaces `findByAnonId(anonId)`, which took the
   * anonId straight off the query string and so listed anybody's orders to
   * anybody who could guess one (#7).
   */
  async findMine(owner: OwnerContext, page: number = 1, limit: number = 10) {
    const { safePage, safeLimit, skip } = this.clampPaging(page, limit);
    const where = this.ownerFilter(owner);

    const [data, total] = await Promise.all([
      this.prisma.printOrder.findMany({
        where,
        skip,
        take: safeLimit,
        include: { prints: true },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.printOrder.count({ where }),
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

  async findPrinterOrders(
    userId: number,
    page: number = 1,
    limit: number = 10,
  ) {
    // Cached identity (60s, invalidated by PrinterService) rather than a bare
    // findUnique: this runs on every poll of a loop that ticks every ~10s per
    // shop, and none of the three fields it returns change between polls. It
    // throws the same 404 as before for a user with no printer.
    const printer = await this.deviceIdentity.resolvePrinterIdentity(userId);

    const { safePage, safeLimit, skip } = this.clampPaging(page, limit);

    // OFFLINE withholds the queue from the machine — that is the difference
    // between it and DRAINING, which keeps printing what customers have already
    // paid for. An empty page rather than a 403: the client polls this on a
    // loop, and a printer being out of service is a normal state to poll during,
    // not an error to retry against.
    //
    // Returned early rather than folded into `where` below, because that filter
    // is the contract for "what work exists" and is asserted verbatim in the
    // specs; a state clause buried in it would make both harder to read.
    //
    // Returned directly and NOT through the cache below, which matters: state
    // lives in the `printer` namespace, so bringing a machine back online
    // bumps that namespace but not `queue`. A cached empty page would keep the
    // shop's queue empty for a further TTL after it came back.
    if (printer.state === 'OFFLINE') {
      return {
        data: [],
        meta: { total: 0, page: safePage, limit: safeLimit, totalPages: 0 },
      };
    }

    // Keyed on the CLAMPED page/limit, never the raw query params: `1`, `1.0`,
    // `01` and `1e0` are four distinct strings and would mint four keys for
    // one page. Against a Redis running `noeviction` for the job queue, an
    // unbounded key space is a denial of service on payments, not merely a
    // wasteful cache — so the bound is structural, not incidental.
    return this.cache.wrap(
      { ns: 'queue', scope: printer.id, id: `p${safePage}:l${safeLimit}` },
      CACHE_TTL_SECONDS.printerQueue,
      () => this.loadPrinterOrdersPage(printer.id, skip, safePage, safeLimit),
    );
  }

  /**
   * One page of a printer's outstanding work.
   *
   * Split out so the cached value is exactly the response body — already
   * mapped and flattened, so nothing downstream depends on a Prisma row
   * surviving a JSON round trip (`Decimal` and `Date` both come back as
   * strings, which is what the client receives either way).
   *
   * The 10s TTL on the wrapper is a backstop, not the correctness mechanism.
   * Freshness comes from the version bumps at the four writers that can change
   * this list — see `invalidateQueue`.
   */
  private async loadPrinterOrdersPage(
    printerId: number,
    skip: number,
    safePage: number,
    safeLimit: number,
  ) {
    // Only orders still awaiting print: paid (SUCCESS) and not yet PRINTED/SENT.
    // Otherwise the shop would be handed jobs it already printed on every poll.
    const where = {
      printerId,
      status: 'RECEIVED' as const,
      payments: {
        some: {
          status: 'SUCCESS' as const,
        },
      },
    };

    const [data, total] = await Promise.all([
      this.prisma.printOrder.findMany({
        where,
        skip,
        take: safeLimit,
        include: {
          // `select`, not `include`, on fileProcess: an `include` would carry
          // `fileKey`/`fileUrl` out to the caller, and an object key must never
          // leave this API (the same rule PrintService is held to). Only the two
          // fields the print client actually needs cross the boundary.
          prints: {
            include: {
              fileProcess: {
                select: { totalPages: true, inkCoveragePct: true },
              },
            },
          },
          payments: { select: PAYMENT_SUMMARY_SELECT },
          // #7. The shop is who acts on a paper jam, and until this was here
          // `NEEDS_ATTENTION` and its `attentionReason` reached the database and
          // no human ever saw them.
          progress: true,
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.printOrder.count({ where }),
    ]);

    return {
      data: data.map((order) => ({
        ...order,
        prints: order.prints.map(({ fileProcess, ...print }) => ({
          ...print,
          // Flattened rather than left nested. `totalPages` is what lets the
          // client split a document into resumable page-range chunks — without
          // it, it submits the whole file and a job killed at page 90 of 100
          // reprints from page 1.
          totalPages: fileProcess.totalPages,
          inkCoveragePct: fileProcess.inkCoveragePct,
        })),
      })),
      meta: {
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.ceil(total / safeLimit),
      },
    };
  }

  async updateStatuses(userId: number, updates: BulkUpdateOrderStatusDto) {
    // Same cached identity as findPrinterOrders — `storedPlainPages` and
    // `storedBannerPages` are not among the fields it returns, and the paper
    // decrement below reads them inside the transaction where it is correct.
    const printer = await this.deviceIdentity.resolvePrinterIdentity(userId);

    const orderIds = updates.orderStatus.map((u) => u.id);

    // One order named twice in a batch has no defined outcome — the two updates
    // run in a transaction in array order, so the final status is whichever
    // happened to be last. Refuse rather than pick.
    if (new Set(orderIds).size !== orderIds.length) {
      throw new BadRequestException(
        'Each order may appear only once in a batch',
      );
    }

    // Verify all orders belong to this printer
    const orders = await this.prisma.printOrder.findMany({
      where: {
        id: { in: orderIds },
      },
      select: {
        id: true,
        printerId: true,
        status: true,
        // The sheets this order will take out of each tray when it prints.
        plainSheetsRequired: true,
        bannerSheetsRequired: true,
        // ...and the plain sheets it has already reported taking, chunk by
        // chunk, while it printed. The claim below settles only the gap.
        plainSheetsConsumed: true,
      },
    });

    if (orders.length !== orderIds.length) {
      throw new NotFoundException('Some orders not found');
    }

    const unowned = orders.filter((o) => o.printerId !== printer.id);
    if (unowned.length > 0) {
      throw new ForbiddenException(
        `You do not have permission to update orders: ${unowned.map((o) => o.id).join(', ')}`,
      );
    }

    // An unpaid order must not be walkable to PRINTED/SENT. The DTO's enum has
    // no AWAITING_PAYMENT member, so the only remaining way to launder one was
    // through this endpoint. All-or-nothing, like the ownership check above.
    const unpaid = orders.filter((o) => o.status === 'AWAITING_PAYMENT');
    if (unpaid.length > 0) {
      throw new ForbiddenException(
        `Orders are awaiting payment and cannot be updated: ${unpaid.map((o) => o.id).join(', ')}`,
      );
    }

    // Forward-only. Without this a shop could walk SENT back to RECEIVED and
    // put a fulfilled job back in its own queue — or, worse, use the status
    // column as a free-form field that no downstream reader can trust. Equal
    // ranks pass so a retried batch is idempotent. All-or-nothing, like the two
    // checks above.
    const byId = new Map(orders.map((o) => [o.id, o]));
    const backwards = updates.orderStatus.filter((u) => {
      const current = byId.get(u.id)!.status;
      return STATUS_RANK[u.status] < STATUS_RANK[current];
    });
    if (backwards.length > 0) {
      throw new BadRequestException(
        `Orders cannot move backwards: ${backwards
          .map((u) => `${u.id} (${byId.get(u.id)!.status} → ${u.status})`)
          .join(', ')}`,
      );
    }

    // The three checks above ran against a snapshot, and then the writes used to
    // go out unconditionally — so two overlapping batches could still walk an
    // order backwards, which is the one thing the rank check exists to prevent
    // (#9). The guard now travels *with* each write: `updateMany` matching only
    // the printer's own rows whose current status is at or below the target and
    // is not AWAITING_PAYMENT. A row that moved under us matches nothing, and a
    // zero count rolls the whole batch back.
    //
    // Interactive, not the array form: `$transaction([...])` has already
    // committed by the time we could inspect the counts.
    await this.prisma.$transaction(async (tx) => {
      for (const u of updates.orderStatus) {
        const { count } = await tx.printOrder.updateMany({
          where: {
            id: u.id,
            printerId: printer.id,
            status: { in: reachableFrom(u.status) as any[] },
          },
          data: { status: u.status as any },
        });

        if (count === 0) {
          throw new BadRequestException(
            `Order ${u.id} changed while this batch was being applied; ` +
              `nothing was updated. Re-read the order and retry.`,
          );
        }

        // The paper this order printed on leaves the tray here — the one point
        // in the system where a job is known to have actually been produced.
        //
        // `SENT` and not just `PRINTED`: `reachableFrom('SENT')` lets a shop
        // move RECEIVED straight to SENT, skipping PRINTED entirely, and that
        // order consumed paper just the same.
        //
        // The guard is `paperDeductedAt: null`, *not* the status transition
        // above. That transition is deliberately idempotent — equal ranks pass
        // so a retried batch is not a 400 — so keying the decrement off it
        // would subtract the sheets again every time the print client re-sends
        // a status it already sent, and it does re-send (see the poll logs in
        // docs/thingstodo.md). Conditioning on the timestamp makes the write
        // exactly-once no matter how many times this runs: the first update
        // claims the row, every later one matches nothing.
        if (u.status === 'PRINTED' || u.status === 'SENT') {
          const claimed = await tx.printOrder.updateMany({
            where: { id: u.id, paperDeductedAt: null },
            data: { paperDeductedAt: new Date() },
          });

          if (claimed.count === 1) {
            const row = byId.get(u.id)!;

            // Plain paper is deducted chunk by chunk as it prints, so by the
            // time an order gets here its sheets are normally already gone and
            // this settles nothing. What is left is the gap a client left
            // behind — it printed, then died or lost the network before it
            // could report the last chunks. Those sheets are really missing
            // from the tray, so they are charged here, which is the whole
            // reason this order-level claim still exists.
            //
            // Clamped at zero: a client that reported more than the order was
            // priced for has already had every one of those sheets deducted,
            // and adding a negative here would hand them back.
            const plainRemainder = Math.max(
              row.plainSheetsRequired - (row.plainSheetsConsumed ?? 0),
              0,
            );

            await tx.printer.update({
              where: { id: printer.id },
              data: {
                // `decrement`, not a read-modify-write: a refill landing at the
                // same moment must add to whatever this leaves behind.
                //
                // Cassette 1 takes the remainder. There is no record of which
                // tray those unreported sheets came from — that record is
                // exactly what went missing — and C1 is both the default tray
                // and the one a machine prints from most.
                storedPlainPagesC1: { decrement: plainRemainder },
                // Legacy flat pool, still written this release for rollback
                // safety, and it takes the SAME remainder rather than the whole
                // order.
                //
                // consumePaper already decremented it per chunk. Charging the
                // full order again here would take most of an order's paper out
                // of this column twice, and the one thing this column is for is
                // being accurate if deploy.ps1 rolls the image back — the
                // previous release reads it to decide whether a shop can accept
                // work, so a doubled deduction would refuse orders the machine
                // could print. consumed + remainder == plainSheetsRequired,
                // which is exactly what the old code deducted in one go.
                storedPlainPages: { decrement: plainRemainder },
                storedBannerPages: {
                  decrement: row.bannerSheetsRequired,
                },
              },
            });
          }
        }
      }
    });

    // After the commit, never inside it. This is the reprint guard: the orders
    // just moved to PRINTED/SENT must be gone from the shop's very next poll.
    await this.invalidateQueue(printer.id);

    return { success: true, updatedCount: orderIds.length };
  }

  /**
   * Live progress for one order, reported by the machine printing it.
   *
   * Deliberately separate from `updateStatuses`, and deliberately not writing
   * `PrintOrder.status`. That column is the payment/fulfilment lifecycle and is
   * forward-only; this is a machine's opinion about a job in flight, which
   * moves in both directions (PRINTING → NEEDS_ATTENTION → PRINTING) and is
   * meaningless once the order is done. Folding them together would mean an
   * out-of-paper report could not be un-reported.
   *
   * Ownership is checked the same way the rest of this service checks it: the
   * printer comes from the caller's session, the order must belong to it, and a
   * mismatch is a 404 rather than a 403 so this cannot be used to probe which
   * order ids exist.
   */
  async reportProgress(
    userId: number,
    printOrderId: number,
    dto: ReportProgressDto,
  ): Promise<void> {
    const device = await this.deviceIdentity.resolve(userId, dto.device_id);

    const order = await this.prisma.printOrder.findFirst({
      where: {
        id: printOrderId,
        printerId: device.printerId,
        // #10: the same paid-order clause `findPrinterOrders`,
        // `PrintService.printerFilter` and `FileProcessService.isPrinterForFile`
        // all use. A device could previously report progress against an
        // AWAITING_PAYMENT order on its own printer — harmless while nothing
        // read the table, but now that `findOne` returns `progress` it would be
        // a way to learn which unpaid orders exist on a printer.
        status: { not: 'AWAITING_PAYMENT' },
        payments: { some: { status: 'SUCCESS' } },
      },
      select: { id: true },
    });
    if (!order) {
      throw new NotFoundException(`Order ${printOrderId} not found`);
    }

    const data = {
      deviceRowId: device.id,
      state: dto.status,
      // Cleared, not left stale, when the client reports a state with no
      // reason: recovering from a paper jam is reported as the absence of a
      // reason, so preserving the old one would leave every recovered printer
      // looking jammed forever.
      attentionReason: dto.attention_reason?.trim() || null,
      chunksDone: dto.chunks_done ?? 0,
      chunksTotal: dto.chunks_total ?? 0,
      sheetsDone: dto.sheets_done ?? 0,
    };

    await this.prisma.printOrderProgress.upsert({
      where: { printOrderId },
      update: data,
      create: { printOrderId, ...data },
    });

    // `progress` is embedded in the cached queue page, so without this a
    // NEEDS_ATTENTION report — the jam the shop is supposed to walk over and
    // clear — would sit invisible behind a stale page. That was the whole
    // point of putting progress in this payload (#7).
    //
    // This does mean the cache turns over on every device tick while a job is
    // actively printing. That is the correct trade: the hit rate that matters
    // is the idle shop polling every 10s and getting the same list back, which
    // is the overwhelming majority of these requests.
    await this.invalidateQueue(device.printerId);
  }
}

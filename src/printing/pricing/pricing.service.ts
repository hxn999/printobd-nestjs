import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma } from 'src/generated/prisma/client';
import { PrintColor, PrintSides } from 'src/generated/prisma/enums';
import { RateCardKey, ResolvedRateCard } from 'src/lib/cost';
import { CreateRateCardDto } from './dto/create-rate-card.dto';
import { UpdateRateCardDto } from './dto/update-rate-card.dto';
import { RateEntryDto } from './dto/rate-entry.dto';
import { CacheService } from 'src/lib/cache/cache.service';
import { CACHE_TTL_SECONDS } from 'src/lib/cache/cache.constants';

/** Hard ceiling on page size, mirroring PrintOrderService. */
const MAX_PAGE_SIZE = 100;

const PRINT_COLORS = [PrintColor.B_W, PrintColor.COLOR] as const;
const PRINT_SIDES = [PrintSides.SINGLE_SIDED, PrintSides.DOUBLE_SIDED] as const;
const TIERS = [0, 1, 2] as const;

/** The 12 (colour, sides, tier) combinations a complete card must price. */
const REQUIRED_COMBINATIONS = PRINT_COLORS.flatMap((printColor) =>
  PRINT_SIDES.flatMap((sides) =>
    TIERS.map((tier) => ({ printColor, sides, tier })),
  ),
);

/**
 * The card fields safe to return on the *public* route. Deliberately narrower
 * than the admin shape: `note` is an internal justification for a price change
 * and `createdById` names the person who made it, neither of which is a
 * customer's business. Same rule as PAYMENT_SUMMARY_SELECT in
 * print-order.service.ts — a caller gets the facts, not the record of them.
 */
const PUBLIC_CARD_SELECT = {
  id: true,
  platformFee: true,
  tier0MaxPct: true,
  tier1MaxPct: true,
  activatedAt: true,
  rates: {
    select: { printColor: true, sides: true, tier: true, rate: true },
  },
} satisfies Prisma.RateCardSelect;

const CARD_INCLUDE = {
  rates: {
    orderBy: [{ printColor: 'asc' }, { sides: 'asc' }, { tier: 'asc' }],
  },
} satisfies Prisma.RateCardInclude;

type CardWithRates = Prisma.RateCardGetPayload<{
  include: typeof CARD_INCLUDE;
}>;

function keyOf(printColor: string, sides: string): RateCardKey {
  return `${printColor}_${sides}` as RateCardKey;
}

/**
 * Prices used to be a constant in `src/lib/cost.ts`, so changing one meant a
 * deploy. They now live in `RateCard` and are edited here.
 *
 * Two rules shape everything below:
 *
 * 1. **A published card is immutable.** Editing prices in place would make
 *    "what did we charge for order #123" unanswerable a month later. Instead a
 *    change is a new draft that gets activated, and every order records the
 *    `rateCardId` that priced it.
 * 2. **A card that cannot price every job is never activated.** `activate`
 *    checks the whole grid up front, because the failure mode on the other side
 *    is `calculateCostWithCoverages` throwing mid-checkout — or worse, an
 *    unpriced combination reaching a customer.
 */
@Injectable()
export class PricingService {
  private readonly logger = new Logger(PricingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheService,
  ) {}

  // ───────────────────────────────────────────────────────────────────────────
  // Reads
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * The card that prices orders right now, flattened for `cost.ts`.
   *
   * Not cached. This is read once per order creation — not per request — so a
   * single indexed row read is cheaper than reasoning about how stale a price
   * is allowed to be across instances.
   *
   * Throws rather than falling back to any built-in default. `cost.ts` has no
   * "give up and return 0" path and this must not become one by the back door:
   * refusing to take an order is recoverable, charging the wrong amount is not.
   */
  async getActiveCard(): Promise<ResolvedRateCard> {
    const card = await this.prisma.rateCard.findFirst({
      where: { active: true },
      include: CARD_INCLUDE,
    });

    if (!card) {
      this.logger.error(
        'No active rate card — orders cannot be priced. Seed one (prisma/seed.ts) or activate a draft.',
      );
      throw new ServiceUnavailableException(
        'Pricing is not configured right now. Please try again shortly.',
      );
    }

    return this.resolve(card);
  }

  /**
   * One specific card, flattened for `cost.ts` — the card an *existing* order
   * was priced by, not the one pricing new orders now.
   *
   * `getActiveCard` above is the wrong function for that and the difference is
   * the whole point: a published card is immutable and every order records the
   * `rateCardId` that priced it, so re-deriving an old order's price against
   * today's active card would produce a confident, wrong answer the moment
   * anyone changed the prices. Used by the admin order breakdown
   * (`PrintOrderService.findOneForAdmin`).
   *
   * Returns `null` rather than throwing for a card that is missing or too
   * incomplete to price with: the caller is explaining a charge that has
   * already happened, and an unexplainable one must still render the order.
   */
  async getCardById(id: number): Promise<ResolvedRateCard | null> {
    const card = await this.prisma.rateCard.findUnique({
      where: { id },
      include: CARD_INCLUDE,
    });

    return card ? this.resolve(card) : null;
  }

  /**
   * The active card as the public route returns it.
   *
   * Cached, unlike `getActiveCard` above, and the difference is worth being
   * precise about because the two read the same row. This one answers a public
   * GET on every customer page load and its output is *displayed*; that one
   * prices an order and its output is *charged*. A card five minutes stale on
   * a price list is a cosmetic inconsistency that the next request corrects; a
   * card five minutes stale at checkout is a customer billed the wrong amount.
   * Sharing one cache entry between them would trade the second risk for the
   * first one's convenience, so they stay separate reads.
   *
   * `activate` is the only writer of `active: true`, so a single bump there is
   * complete invalidation — a new price list is live on the very next request,
   * not 300 seconds later.
   *
   * The cached value is the serialized shape, not the row: `rate` is a Decimal
   * and `activatedAt` a Date, and both already cross the wire as strings.
   */
  async getActiveCardPublic() {
    const card = await this.cache.wrap(
      { ns: 'pricing', id: 'card:public' },
      CACHE_TTL_SECONDS.pricingCardPublic,
      async () => {
        const row = await this.prisma.rateCard.findFirst({
          where: { active: true },
          select: PUBLIC_CARD_SELECT,
        });
        return row ? this.serializePublic(row) : null;
      },
    );

    if (!card) {
      throw new ServiceUnavailableException(
        'Pricing is not configured right now. Please try again shortly.',
      );
    }

    return card;
  }

  async findAll(page = 1, limit = 10) {
    const safeLimit = Math.min(
      Math.max(Math.trunc(limit) || 10, 1),
      MAX_PAGE_SIZE,
    );
    const safePage = Math.max(Math.trunc(page) || 1, 1);
    const skip = (safePage - 1) * safeLimit;

    const [data, total] = await Promise.all([
      this.prisma.rateCard.findMany({
        skip,
        take: safeLimit,
        include: CARD_INCLUDE,
        orderBy: { id: 'desc' },
      }),
      this.prisma.rateCard.count(),
    ]);

    return {
      data: data.map((card) => this.serialize(card)),
      meta: {
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.ceil(total / safeLimit),
      },
    };
  }

  async findOne(id: number) {
    const card = await this.prisma.rateCard.findUnique({
      where: { id },
      include: CARD_INCLUDE,
    });
    if (!card) {
      throw new NotFoundException(`Rate card #${id} not found`);
    }
    return this.serialize(card);
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Writes
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * Creates a draft. Never active — a new card cannot start charging customers
   * without someone explicitly activating it.
   */
  async createDraft(dto: CreateRateCardDto, userId?: number) {
    let base: CardWithRates | null = null;

    if (dto.cloneFromId !== undefined) {
      base = await this.prisma.rateCard.findUnique({
        where: { id: dto.cloneFromId },
        include: CARD_INCLUDE,
      });
      if (!base) {
        throw new NotFoundException(`Rate card #${dto.cloneFromId} not found`);
      }
    }

    const platformFee = dto.platformFee ?? base?.platformFee;
    const tier0MaxPct = dto.tier0MaxPct ?? base?.tier0MaxPct;
    const tier1MaxPct = dto.tier1MaxPct ?? base?.tier1MaxPct;

    if (
      platformFee === undefined ||
      tier0MaxPct === undefined ||
      tier1MaxPct === undefined
    ) {
      throw new BadRequestException(
        'platformFee, tier0MaxPct and tier1MaxPct are required unless cloneFromId supplies them',
      );
    }

    // Clone first, then apply the explicit entries over it, so `cloneFromId`
    // plus a single `rates` entry is "the current prices, with this one tier
    // changed" — the request this API exists to make easy.
    const merged = new Map<string, RateEntryDto>();
    for (const rate of base?.rates ?? []) {
      merged.set(this.rateKey(rate), {
        printColor: rate.printColor,
        sides: rate.sides,
        tier: rate.tier,
        rate: Number(rate.rate),
      });
    }
    for (const entry of this.assertNoDuplicates(dto.rates ?? [])) {
      merged.set(this.rateKey(entry), entry);
    }

    const card = await this.prisma.rateCard.create({
      data: {
        // Explicitly null, not false: `active` is a nullable unique column and
        // `false` would collide across every draft (see schema.prisma).
        active: null,
        platformFee,
        tier0MaxPct,
        tier1MaxPct,
        note: dto.note ?? null,
        createdById: userId ?? null,
        rates: {
          create: [...merged.values()].map((entry) => ({
            printColor: entry.printColor,
            sides: entry.sides,
            tier: entry.tier,
            rate: new Prisma.Decimal(entry.rate),
          })),
        },
      },
      include: CARD_INCLUDE,
    });

    this.logger.log(
      `Rate card draft #${card.id} created by user ${userId ?? 'unknown'}` +
        (dto.cloneFromId ? ` (cloned from #${dto.cloneFromId})` : ''),
    );

    return this.serialize(card);
  }

  /**
   * Edits a draft in place. Refuses anything that has ever been activated —
   * that history is what makes an order's price explicable later.
   */
  async updateDraft(id: number, dto: UpdateRateCardDto) {
    const card = await this.assertDraft(id);
    const entries = this.assertNoDuplicates(dto.rates ?? []);

    const updated = await this.prisma.$transaction(async (tx) => {
      // Upsert per entry, keyed on the compound unique. A `deleteMany` +
      // `createMany` would be shorter but would turn a partial `rates` list
      // into a silent wipe of every price not named in it.
      for (const entry of entries) {
        await tx.rateCardRate.upsert({
          where: {
            rateCardId_printColor_sides_tier: {
              rateCardId: card.id,
              printColor: entry.printColor,
              sides: entry.sides,
              tier: entry.tier,
            },
          },
          create: {
            rateCardId: card.id,
            printColor: entry.printColor,
            sides: entry.sides,
            tier: entry.tier,
            rate: new Prisma.Decimal(entry.rate),
          },
          update: { rate: new Prisma.Decimal(entry.rate) },
        });
      }

      return tx.rateCard.update({
        where: { id: card.id },
        data: {
          platformFee: dto.platformFee ?? undefined,
          tier0MaxPct: dto.tier0MaxPct ?? undefined,
          tier1MaxPct: dto.tier1MaxPct ?? undefined,
          note: dto.note ?? undefined,
        },
        include: CARD_INCLUDE,
      });
    });

    return this.serialize(updated);
  }

  /**
   * Publishes a draft: from here on it prices every new order.
   *
   * Validation happens before the flip and inside the transaction, because the
   * cost of getting this wrong is charged to customers. The old card is stood
   * down in the same transaction — there is never a moment with two active
   * cards, and never one with none.
   */
  async activate(id: number) {
    const card = await this.prisma.rateCard.findUnique({
      where: { id },
      include: CARD_INCLUDE,
    });
    if (!card) {
      throw new NotFoundException(`Rate card #${id} not found`);
    }
    if (card.active) {
      // Idempotent rather than a 409: re-issuing the activation that already
      // took effect is not an error, and a retried request should not need to
      // know whether the first one landed.
      return this.serialize(card);
    }

    this.assertComplete(card);

    const activated = await this.prisma.$transaction(async (tx) => {
      // Null, not false — see the `active` doc comment in schema.prisma. This
      // must run before the insert below or the unique index rejects it.
      await tx.rateCard.updateMany({
        where: { active: true },
        data: { active: null },
      });

      return tx.rateCard.update({
        where: { id: card.id },
        data: { active: true, activatedAt: new Date() },
        include: CARD_INCLUDE,
      });
    });

    // The only writer of `active: true`, so this one bump is the whole
    // invalidation story for the public card. After the transaction, never
    // inside it — a rollback would otherwise retire a card that is still live.
    await this.cache.invalidate('pricing');

    this.logger.log(
      `Rate card #${activated.id} activated (platformFee ${activated.platformFee} Tk, tiers <=${activated.tier0MaxPct}%/<=${activated.tier1MaxPct}%)`,
    );

    return this.serialize(activated);
  }

  /** Deletes a draft. Rates go with it via the cascade. */
  async removeDraft(id: number) {
    const card = await this.assertDraft(id);
    await this.prisma.rateCard.delete({ where: { id: card.id } });
    return { id: card.id, deleted: true };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Internals
  // ───────────────────────────────────────────────────────────────────────────

  private rateKey(entry: { printColor: string; sides: string; tier: number }) {
    return `${entry.printColor}_${entry.sides}_${entry.tier}`;
  }

  /**
   * Two entries for the same combination in one request is ambiguous, and
   * last-one-wins would quietly pick a price for the caller. Refuse instead.
   */
  private assertNoDuplicates(entries: RateEntryDto[]): RateEntryDto[] {
    const seen = new Set<string>();
    for (const entry of entries) {
      const key = this.rateKey(entry);
      if (seen.has(key)) {
        throw new BadRequestException(
          `Duplicate rate for ${entry.printColor} / ${entry.sides} / tier ${entry.tier}`,
        );
      }
      seen.add(key);
    }
    return entries;
  }

  private async assertDraft(id: number): Promise<CardWithRates> {
    const card = await this.prisma.rateCard.findUnique({
      where: { id },
      include: CARD_INCLUDE,
    });
    if (!card) {
      throw new NotFoundException(`Rate card #${id} not found`);
    }
    // `activatedAt`, not `active`: a card that was activated and later
    // superseded is still a card customers were charged against, so it stays
    // read-only forever.
    if (card.activatedAt) {
      throw new ConflictException(
        `Rate card #${id} has been activated and is immutable. Create a new card (cloneFromId: ${id}) to change prices.`,
      );
    }
    return card;
  }

  /**
   * Everything that must hold before a card is allowed to price real orders.
   * Each check corresponds to a way `calculateCostWithCoverages` would
   * otherwise misbehave: a missing entry throws mid-checkout, a zero rate is a
   * free print, and inverted cutoffs make a tier unreachable.
   */
  private assertComplete(card: CardWithRates): void {
    const problems: string[] = [];

    if (card.platformFee < 0) {
      problems.push('platformFee must not be negative');
    }
    if (
      card.tier0MaxPct < 1 ||
      card.tier1MaxPct > 99 ||
      card.tier0MaxPct >= card.tier1MaxPct
    ) {
      problems.push(
        `coverage cutoffs must satisfy 0 < tier0MaxPct (${card.tier0MaxPct}) < tier1MaxPct (${card.tier1MaxPct}) < 100`,
      );
    }

    const byKey = new Map(card.rates.map((rate) => [this.rateKey(rate), rate]));
    for (const combination of REQUIRED_COMBINATIONS) {
      const rate = byKey.get(this.rateKey(combination));
      if (!rate) {
        problems.push(
          `missing rate for ${combination.printColor} / ${combination.sides} / tier ${combination.tier}`,
        );
      } else if (Number(rate.rate) <= 0) {
        problems.push(
          `rate for ${combination.printColor} / ${combination.sides} / tier ${combination.tier} must be greater than 0`,
        );
      }
    }

    if (problems.length > 0) {
      throw new BadRequestException(
        `Rate card #${card.id} cannot be activated: ${problems.join('; ')}`,
      );
    }
  }

  /** DB row → the plain-number shape `cost.ts` prices against. */
  private resolve(card: CardWithRates): ResolvedRateCard {
    const rates = {} as Record<RateCardKey, [number, number, number]>;

    for (const rate of card.rates) {
      const key = keyOf(rate.printColor, rate.sides);
      // Decimal → number happens here and nowhere else. Rates are two decimal
      // places of Taka, far inside what a double represents exactly, and the
      // per-print result is rounded before it is persisted.
      (rates[key] ??= [0, 0, 0])[rate.tier] = Number(rate.rate);
    }

    return {
      id: card.id,
      platformFee: card.platformFee,
      tier0MaxPct: card.tier0MaxPct,
      tier1MaxPct: card.tier1MaxPct,
      rates,
    };
  }

  /**
   * DB row → JSON, admin shape. Two normalisations that would otherwise land on
   * every consumer: `Decimal` serializes as a string over JSON, and `active` is
   * `true | null` in the database (the unique-index trick) but should read as a
   * plain boolean to a client.
   */
  private serialize(card: CardWithRates) {
    const { rates, active, ...rest } = card;
    return {
      ...rest,
      active: active === true,
      rates: rates.map((rate) => ({ ...rate, rate: Number(rate.rate) })),
    };
  }

  /** Same, for the public projection — which carries no `active` field, being
   * by definition the active card. */
  private serializePublic(
    card: Prisma.RateCardGetPayload<{ select: typeof PUBLIC_CARD_SELECT }>,
  ) {
    return {
      ...card,
      rates: card.rates.map((rate) => ({ ...rate, rate: Number(rate.rate) })),
    };
  }
}

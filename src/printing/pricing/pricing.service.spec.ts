import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PricingService } from './pricing.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { CacheService } from 'src/lib/cache/cache.service';
import { fakeCacheService } from 'src/test/cache-test-double';
import { Prisma } from 'src/generated/prisma/client';

/**
 * Prices are data now, so the guarantees that used to come free from being a
 * compiled-in constant have to be tested for:
 *
 *  - a card that cannot price every job never becomes the active one;
 *  - a card that has priced real orders can never be edited afterwards;
 *  - there is never more than one active card, and never zero silently.
 *
 * The `Decimal` boundary is exercised deliberately: rates come back from
 * Postgres as `Prisma.Decimal`, and `Number(decimal)` is the only place that is
 * unwrapped. A regression there prices everything at `NaN`.
 */
const D = (n: number) => new Prisma.Decimal(n);

/** A full, valid grid at the seeded prices. */
const fullRates = () =>
  (['B_W', 'COLOR'] as const).flatMap((printColor) =>
    (['SINGLE_SIDED', 'DOUBLE_SIDED'] as const).flatMap((sides) =>
      [0, 1, 2].map((tier) => ({
        id: 0,
        rateCardId: 1,
        printColor,
        sides,
        tier,
        rate: D(printColor === 'COLOR' ? 3 : 2),
      })),
    ),
  );

const card = (overrides: Record<string, any> = {}) => ({
  id: 1,
  active: true,
  platformFee: 1,
  tier0MaxPct: 10,
  tier1MaxPct: 50,
  note: null,
  createdAt: new Date(),
  activatedAt: new Date(),
  createdById: null,
  rates: fullRates(),
  ...overrides,
});

describe('PricingService', () => {
  let service: PricingService;
  let cache = fakeCacheService();
  let prisma: any;

  beforeEach(async () => {
    cache = fakeCacheService();
    prisma = {
      rateCard: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        delete: jest.fn().mockResolvedValue({}),
      },
      rateCardRate: { upsert: jest.fn().mockResolvedValue({}) },
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockImplementation((arg: any) =>
      typeof arg === 'function' ? arg(prisma) : Promise.all(arg),
    );

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PricingService,
        { provide: PrismaService, useValue: prisma },
        { provide: CacheService, useValue: cache },
      ],
    }).compile();

    service = module.get(PricingService);
  });

  describe('getActiveCard', () => {
    /**
     * Asserted negatively and on purpose. This is the money path — the card it
     * returns is what a customer is charged — and it is read once per order,
     * not once per request, so caching it would buy a single indexed row read
     * in exchange for a window where two instances price the same order
     * differently across an activation. Its public twin is cached; this one
     * must not be, and a refactor that "finishes the job" should fail here.
     */
    it('never reads through the cache', async () => {
      prisma.rateCard.findFirst.mockResolvedValue(card());

      await service.getActiveCard();

      expect(cache.wrap).not.toHaveBeenCalled();
    });

    it('flattens the rate rows into the grid cost.ts prices against', async () => {
      prisma.rateCard.findFirst.mockResolvedValue(card());

      const resolved = await service.getActiveCard();

      expect(resolved.id).toBe(1);
      expect(resolved.platformFee).toBe(1);
      expect(resolved.tier0MaxPct).toBe(10);
      expect(resolved.rates.B_W_SINGLE_SIDED).toEqual([2, 2, 2]);
      expect(resolved.rates.COLOR_DOUBLE_SIDED).toEqual([3, 3, 3]);
    });

    it('returns plain numbers, never Decimal', async () => {
      // A Decimal reaching cost.ts multiplies to a Decimal and every price
      // assertion downstream silently changes type.
      prisma.rateCard.findFirst.mockResolvedValue(card());

      const resolved = await service.getActiveCard();

      for (const tiers of Object.values(resolved.rates)) {
        for (const rate of tiers) {
          expect(typeof rate).toBe('number');
          expect(Number.isFinite(rate)).toBe(true);
        }
      }
    });

    it('keeps each tier in its own slot', async () => {
      prisma.rateCard.findFirst.mockResolvedValue(
        card({
          rates: fullRates().map((rate) =>
            rate.printColor === 'B_W' && rate.sides === 'SINGLE_SIDED'
              ? { ...rate, rate: D([1, 10, 100][rate.tier]) }
              : rate,
          ),
        }),
      );

      const resolved = await service.getActiveCard();
      expect(resolved.rates.B_W_SINGLE_SIDED).toEqual([1, 10, 100]);
    });

    it('refuses to price anything when no card is active', async () => {
      // Deliberately not a fallback to built-in rates: charging a price nobody
      // chose is worse than declining the order.
      prisma.rateCard.findFirst.mockResolvedValue(null);

      await expect(service.getActiveCard()).rejects.toThrow(
        ServiceUnavailableException,
      );
    });
  });

  describe('activate', () => {
    // The only writer of `active: true`, so this one bump is the whole
    // invalidation story — new prices are live on the next request, not after
    // the TTL lapses.
    it('retires the cached public card', async () => {
      const draft = card({ id: 2, active: null, activatedAt: null });
      prisma.rateCard.findUnique.mockResolvedValue(draft);
      prisma.rateCard.update.mockResolvedValue(
        card({ id: 2, activatedAt: new Date() }),
      );

      await service.activate(2);

      expect(cache.invalidate).toHaveBeenCalledWith('pricing');
    });

    it('stands the previous card down in the same transaction', async () => {
      const draft = card({ id: 2, active: null, activatedAt: null });
      prisma.rateCard.findUnique.mockResolvedValue(draft);
      prisma.rateCard.update.mockResolvedValue(
        card({ id: 2, activatedAt: new Date() }),
      );

      await service.activate(2);

      expect(prisma.rateCard.updateMany).toHaveBeenCalledWith({
        where: { active: true },
        data: { active: null },
      });
      expect(prisma.rateCard.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 2 },
          data: expect.objectContaining({ active: true }),
        }),
      );
      // Both writes inside one transaction — otherwise there is a window with
      // no active card at all, and every order in it is refused.
      expect(prisma.$transaction).toHaveBeenCalled();
    });

    it('sets active to null rather than false when standing a card down', async () => {
      // `active` is a nullable unique column; `false` on two cards collides.
      const draft = card({ id: 2, active: null, activatedAt: null });
      prisma.rateCard.findUnique.mockResolvedValue(draft);
      prisma.rateCard.update.mockResolvedValue(card({ id: 2 }));

      await service.activate(2);

      expect(prisma.rateCard.updateMany.mock.calls[0][0].data.active).toBeNull();
    });

    it('refuses a card missing any of the twelve combinations', async () => {
      const incomplete = card({
        id: 2,
        active: null,
        activatedAt: null,
        rates: fullRates().filter(
          (rate) =>
            !(
              rate.printColor === 'COLOR' &&
              rate.sides === 'DOUBLE_SIDED' &&
              rate.tier === 2
            ),
        ),
      });
      prisma.rateCard.findUnique.mockResolvedValue(incomplete);

      await expect(service.activate(2)).rejects.toThrow(BadRequestException);
      await expect(service.activate(2)).rejects.toThrow(
        /COLOR \/ DOUBLE_SIDED \/ tier 2/,
      );
      expect(prisma.rateCard.updateMany).not.toHaveBeenCalled();
    });

    it('refuses a zero rate, which would be a free print', async () => {
      prisma.rateCard.findUnique.mockResolvedValue(
        card({
          id: 2,
          active: null,
          activatedAt: null,
          rates: fullRates().map((rate, i) =>
            i === 0 ? { ...rate, rate: D(0) } : rate,
          ),
        }),
      );

      await expect(service.activate(2)).rejects.toThrow(BadRequestException);
      expect(prisma.rateCard.updateMany).not.toHaveBeenCalled();
    });

    it('refuses inverted coverage cutoffs, which make a tier unreachable', async () => {
      prisma.rateCard.findUnique.mockResolvedValue(
        card({
          id: 2,
          active: null,
          activatedAt: null,
          tier0MaxPct: 60,
          tier1MaxPct: 20,
        }),
      );

      await expect(service.activate(2)).rejects.toThrow(BadRequestException);
    });

    it('is idempotent for a card that is already active', async () => {
      prisma.rateCard.findUnique.mockResolvedValue(card({ id: 1 }));

      const result = await service.activate(1);

      expect(result.active).toBe(true);
      // A retried activation must not churn the row — the second call would
      // otherwise rewrite `activatedAt` and lose when prices actually changed.
      expect(prisma.rateCard.update).not.toHaveBeenCalled();
    });

    it('404s an id that does not exist', async () => {
      prisma.rateCard.findUnique.mockResolvedValue(null);
      await expect(service.activate(99)).rejects.toThrow(NotFoundException);
    });
  });

  describe('draft immutability', () => {
    it('refuses to edit a card that has been activated', async () => {
      prisma.rateCard.findUnique.mockResolvedValue(card({ id: 1 }));

      await expect(service.updateDraft(1, { platformFee: 9 })).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.rateCard.update).not.toHaveBeenCalled();
    });

    it('refuses to edit a card that was activated and later superseded', async () => {
      // `active: null` but `activatedAt` set — customers were charged against
      // this card, so it stays read-only forever.
      prisma.rateCard.findUnique.mockResolvedValue(
        card({ id: 1, active: null, activatedAt: new Date() }),
      );

      await expect(service.updateDraft(1, { platformFee: 9 })).rejects.toThrow(
        ConflictException,
      );
    });

    it('refuses to delete a card that has been activated', async () => {
      prisma.rateCard.findUnique.mockResolvedValue(card({ id: 1 }));

      await expect(service.removeDraft(1)).rejects.toThrow(ConflictException);
      expect(prisma.rateCard.delete).not.toHaveBeenCalled();
    });

    it('deletes a draft', async () => {
      prisma.rateCard.findUnique.mockResolvedValue(
        card({ id: 3, active: null, activatedAt: null }),
      );

      await expect(service.removeDraft(3)).resolves.toEqual({
        id: 3,
        deleted: true,
      });
      expect(prisma.rateCard.delete).toHaveBeenCalledWith({ where: { id: 3 } });
    });
  });

  describe('updateDraft', () => {
    beforeEach(() => {
      prisma.rateCard.findUnique.mockResolvedValue(
        card({ id: 3, active: null, activatedAt: null }),
      );
      prisma.rateCard.update.mockResolvedValue(
        card({ id: 3, active: null, activatedAt: null }),
      );
    });

    it('upserts only the tiers named, leaving the rest of the grid alone', async () => {
      await service.updateDraft(3, {
        rates: [
          { printColor: 'COLOR', sides: 'SINGLE_SIDED', tier: 2, rate: 6 },
        ] as any,
      });

      // One upsert, not a wipe-and-recreate: a partial `rates` list must not
      // silently delete the eleven prices it does not mention.
      expect(prisma.rateCardRate.upsert).toHaveBeenCalledTimes(1);
      const call = prisma.rateCardRate.upsert.mock.calls[0][0];
      expect(call.where.rateCardId_printColor_sides_tier).toEqual({
        rateCardId: 3,
        printColor: 'COLOR',
        sides: 'SINGLE_SIDED',
        tier: 2,
      });
      expect(Number(call.update.rate)).toBe(6);
    });

    it('refuses two prices for the same combination in one request', async () => {
      await expect(
        service.updateDraft(3, {
          rates: [
            { printColor: 'B_W', sides: 'SINGLE_SIDED', tier: 0, rate: 2 },
            { printColor: 'B_W', sides: 'SINGLE_SIDED', tier: 0, rate: 9 },
          ] as any,
        }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.rateCardRate.upsert).not.toHaveBeenCalled();
    });

    it('leaves untouched settings alone rather than nulling them', async () => {
      await service.updateDraft(3, { platformFee: 4 });

      const data = prisma.rateCard.update.mock.calls[0][0].data;
      expect(data.platformFee).toBe(4);
      expect(data.tier0MaxPct).toBeUndefined();
      expect(data.tier1MaxPct).toBeUndefined();
    });
  });

  describe('createDraft', () => {
    it('is never born active', async () => {
      prisma.rateCard.create.mockResolvedValue(
        card({ id: 4, active: null, activatedAt: null }),
      );

      await service.createDraft(
        { platformFee: 1, tier0MaxPct: 10, tier1MaxPct: 50 },
        7,
      );

      const data = prisma.rateCard.create.mock.calls[0][0].data;
      expect(data.active).toBeNull();
      expect(data.createdById).toBe(7);
    });

    it('clones the source grid and applies the overrides over it', async () => {
      prisma.rateCard.findUnique.mockResolvedValue(card({ id: 1 }));
      prisma.rateCard.create.mockResolvedValue(
        card({ id: 5, active: null, activatedAt: null }),
      );

      await service.createDraft({
        cloneFromId: 1,
        rates: [
          { printColor: 'COLOR', sides: 'SINGLE_SIDED', tier: 2, rate: 6 },
        ] as any,
      });

      const created = prisma.rateCard.create.mock.calls[0][0].data.rates.create;
      // Still the full grid, with exactly one price changed — the request this
      // API exists to make easy.
      expect(created).toHaveLength(12);
      const edited = created.find(
        (r: any) =>
          r.printColor === 'COLOR' && r.sides === 'SINGLE_SIDED' && r.tier === 2,
      );
      expect(Number(edited.rate)).toBe(6);
      const untouched = created.find(
        (r: any) =>
          r.printColor === 'B_W' && r.sides === 'SINGLE_SIDED' && r.tier === 0,
      );
      expect(Number(untouched.rate)).toBe(2);
    });

    it('inherits the settings of the card it clones', async () => {
      prisma.rateCard.findUnique.mockResolvedValue(
        card({ id: 1, platformFee: 7, tier0MaxPct: 15, tier1MaxPct: 60 }),
      );
      prisma.rateCard.create.mockResolvedValue(card({ id: 6 }));

      await service.createDraft({ cloneFromId: 1 });

      const data = prisma.rateCard.create.mock.calls[0][0].data;
      expect(data.platformFee).toBe(7);
      expect(data.tier0MaxPct).toBe(15);
      expect(data.tier1MaxPct).toBe(60);
    });

    it('refuses a card with no settings and nothing to clone them from', async () => {
      await expect(service.createDraft({})).rejects.toThrow(
        BadRequestException,
      );
    });

    it('404s a cloneFromId that does not exist', async () => {
      prisma.rateCard.findUnique.mockResolvedValue(null);
      await expect(service.createDraft({ cloneFromId: 99 })).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('public projection', () => {
    it('carries prices but not the internal note or author', async () => {
      // PUBLIC_CARD_SELECT is what keeps `note` (why a price changed) and
      // `createdById` (who changed it) off an unauthenticated route.
      prisma.rateCard.findFirst.mockResolvedValue({
        id: 1,
        platformFee: 1,
        tier0MaxPct: 10,
        tier1MaxPct: 50,
        activatedAt: new Date(),
        rates: fullRates().map(({ printColor, sides, tier, rate }) => ({
          printColor,
          sides,
          tier,
          rate,
        })),
      });

      const result: any = await service.getActiveCardPublic();

      expect(result.platformFee).toBe(1);
      expect(result.rates).toHaveLength(12);
      expect(typeof result.rates[0].rate).toBe('number');
      expect(result).not.toHaveProperty('note');
      expect(result).not.toHaveProperty('createdById');

      const select = prisma.rateCard.findFirst.mock.calls[0][0].select;
      expect(select.note).toBeUndefined();
      expect(select.createdById).toBeUndefined();
    });

    it('503s rather than reporting no prices at all', async () => {
      prisma.rateCard.findFirst.mockResolvedValue(null);
      await expect(service.getActiveCardPublic()).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('reads through the cache — this is a per-page-load public route', async () => {
      prisma.rateCard.findFirst.mockResolvedValue(null);

      await expect(service.getActiveCardPublic()).rejects.toThrow(
        ServiceUnavailableException,
      );

      expect(cache.wrap).toHaveBeenCalledWith(
        { ns: 'pricing', id: 'card:public' },
        300,
        expect.any(Function),
      );
    });
  });
});

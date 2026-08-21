import { BadRequestException } from '@nestjs/common';
import {
  calculateCostWithCoverages,
  explainCostWithCoverages,
  parsePageRange,
  sheetsForPrint,
  BANNER_SHEETS,
  MAX_PAGES_PER_SLIDE,
  ResolvedRateCard,
} from './cost';

// ─────────────────────────────────────────────────────────────────────────────
// Tier 4 of docs/hardening-plan.md — pricing.
//
// This is the money function: its return value is what the customer is charged
// and what the printer is paid from. Every case below is either a price
// assertion or a proof that an input it cannot price is *refused* rather than
// quietly priced at 0.
//
// The rate card is no longer a constant in cost.ts — it is a database row
// edited through /api/pricing, and arrives here as an argument. FLAT_CARD below
// reproduces the values that used to be compiled in (B_W 2.0 Tk/side, COLOR 3.0
// Tk/side, flat across all three coverage tiers, 10%/50% cutoffs), so every
// price assertion written against the old card still means what it did.
//
// Tests that would silently pass on a flat card (the tier boundaries) assert
// the selected tier index instead, and TIERED_CARD covers the case the flat
// card cannot: rates that actually differ per tier.
// ─────────────────────────────────────────────────────────────────────────────

const FLAT_CARD: ResolvedRateCard = {
  id: 1,
  platformFee: 1,
  tier0MaxPct: 10,
  tier1MaxPct: 50,
  rates: {
    B_W_SINGLE_SIDED: [2.0, 2.0, 2.0],
    B_W_DOUBLE_SIDED: [2.0, 2.0, 2.0],
    COLOR_SINGLE_SIDED: [3.0, 3.0, 3.0],
    COLOR_DOUBLE_SIDED: [3.0, 3.0, 3.0],
  },
};

/** Distinct rate per tier, so a tier mix-up changes the number. */
const TIERED_CARD: ResolvedRateCard = {
  ...FLAT_CARD,
  id: 2,
  rates: {
    B_W_SINGLE_SIDED: [1, 10, 100],
    B_W_DOUBLE_SIDED: [1, 10, 100],
    COLOR_SINGLE_SIDED: [2, 20, 200],
    COLOR_DOUBLE_SIDED: [2, 20, 200],
  },
};

/**
 * Single-sided and double-sided priced differently, so the odd-last-side rule
 * is visible in the number.
 *
 * Every other card here — and the seed card in prisma/seed.ts — charges the
 * same rate for both, which makes the rule a no-op and would let it regress
 * without a single test going red.
 */
const SIDED_CARD: ResolvedRateCard = {
  ...FLAT_CARD,
  id: 3,
  rates: {
    B_W_SINGLE_SIDED: [5, 5, 5],
    B_W_DOUBLE_SIDED: [2, 2, 2],
    COLOR_SINGLE_SIDED: [9, 9, 9],
    COLOR_DOUBLE_SIDED: [3, 3, 3],
  },
};

/** Minimal valid input; each test overrides only what it is about. */
const base = {
  totalPages: 1,
  copies: 1,
  sides: 'SINGLE_SIDED',
  printColor: 'B_W',
  printPages: 'ALL',
  pagesPerSlide: 1,
  rateCard: FLAT_CARD,
};

type CostInput = Parameters<typeof calculateCostWithCoverages>[0];

// The cast is because `Partial<CostInput>` makes `rateCard` optional, which the
// spread of `base` always supplies — the alternative is repeating the card in
// every one of the cases below.
const cost = (overrides: Partial<CostInput> = {}) =>
  calculateCostWithCoverages({ ...base, ...overrides } as CostInput);

/** All pages at full coverage — the default for an unknown page. */
const fullCoverage = (n: number) => Array.from({ length: n }, () => 1);

describe('calculateCostWithCoverages', () => {
  describe('baseline pricing', () => {
    it('prices 1 page / 1 copy B&W single-sided at one side', () => {
      expect(cost()).toBe(2);
    });

    it('prices 1 page / 1 copy COLOR at the colour rate', () => {
      expect(cost({ printColor: 'COLOR' })).toBe(3);
    });

    it('charges per page for a multi-page document', () => {
      expect(cost({ totalPages: 10, coverages: fullCoverage(10) })).toBe(20);
    });

    it('multiplies by copies', () => {
      expect(
        cost({ totalPages: 3, copies: 4, coverages: fullCoverage(3) }),
      ).toBe(3 * 4 * 2);
    });

    it('is linear in copies (no quantity discount is silently applied)', () => {
      const one = cost({
        totalPages: 5,
        copies: 1,
        coverages: fullCoverage(5),
      });
      const ten = cost({
        totalPages: 5,
        copies: 10,
        coverages: fullCoverage(5),
      });
      expect(ten).toBe(one * 10);
    });
  });

  describe('sides', () => {
    // DOUBLE_SIDED charges per side actually printed. The odd-page-count case is
    // the classic off-by-one: 3 pages is 2 sheets but still only 3 printed
    // sides, and must never be charged as 4.
    //
    // *Which* row each side is charged from is the odd-last-side rule, and this
    // card cannot see it — FLAT_CARD prices single and double alike, so 3 sides
    // is 6 either way. That rule is pinned separately, against SIDED_CARD.
    it('charges 3 printed sides for a 3-page double-sided job, not 4', () => {
      expect(
        cost({
          totalPages: 3,
          sides: 'DOUBLE_SIDED',
          coverages: fullCoverage(3),
        }),
      ).toBe(6);
    });

    it('charges the same for an even page count on either sides setting', () => {
      const single = cost({
        totalPages: 4,
        sides: 'SINGLE_SIDED',
        coverages: fullCoverage(4),
      });
      const double = cost({
        totalPages: 4,
        sides: 'DOUBLE_SIDED',
        coverages: fullCoverage(4),
      });
      expect(single).toBe(8);
      expect(double).toBe(8);
    });

    it('refuses an unsupported sides value instead of pricing it at 0', () => {
      // The old `RATE_CARD[key]?.[tier] ?? 0` made this a free print.
      expect(() => cost({ sides: 'TRIPLE_SIDED' })).toThrow(
        BadRequestException,
      );
    });

    it('refuses an unsupported printColor value', () => {
      expect(() => cost({ printColor: 'CMYK' })).toThrow(BadRequestException);
    });

    it('is case-sensitive on the rate-card key and refuses lowercase', () => {
      expect(() => cost({ printColor: 'color' })).toThrow(BadRequestException);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // The last sheet of an odd-length duplex job has a blank back — it went
  // through the machine single-sided, so it is billed from the single-sided
  // row. Every case here uses SIDED_CARD, where the two rows differ (5 vs 2
  // B_W, 9 vs 3 COLOR); on a card where they match the rule is invisible.
  // ───────────────────────────────────────────────────────────────────────────
  describe('odd-length double-sided jobs', () => {
    const sided = (overrides: Partial<CostInput> = {}) =>
      cost({ sides: 'DOUBLE_SIDED', rateCard: SIDED_CARD, ...overrides });

    it('bills the odd last side at the single-sided rate', () => {
      // 3 sides: 2 duplex (2+2) + 1 single (5).
      expect(sided({ totalPages: 3, coverages: fullCoverage(3) })).toBe(
        2 + 2 + 5,
      );
    });

    it('bills a lone page as a single-sided print', () => {
      // 1 side, and it is the odd one — a one-page "duplex" job never duplexes.
      expect(sided({ totalPages: 1, coverages: fullCoverage(1) })).toBe(5);
    });

    it('leaves an even side count entirely at the double-sided rate', () => {
      expect(sided({ totalPages: 4, coverages: fullCoverage(4) })).toBe(4 * 2);
    });

    it('uses the single-sided rate of the same colour', () => {
      expect(
        sided({
          totalPages: 3,
          printColor: 'COLOR',
          coverages: fullCoverage(3),
        }),
      ).toBe(3 + 3 + 9);
    });

    it('never touches a SINGLE_SIDED job', () => {
      expect(
        cost({
          totalPages: 3,
          sides: 'SINGLE_SIDED',
          rateCard: SIDED_CARD,
          coverages: fullCoverage(3),
        }),
      ).toBe(3 * 5);
    });

    it('counts physical sides, not pages, when deciding oddness', () => {
      // 5 pages 2-up = 3 sides (2+2+1) — odd, so the last side is single-sided.
      // Counting the 5 *pages* instead would call this odd for the wrong reason
      // and get the right answer by luck; 6 pages 2-up = 3 sides is the case
      // that separates them.
      expect(
        sided({ totalPages: 5, pagesPerSlide: 2, coverages: fullCoverage(5) }),
      ).toBe(2 + 2 + 5);

      // 6 pages (even) 2-up = 3 sides (odd) -> still an odd last side.
      expect(
        sided({ totalPages: 6, pagesPerSlide: 2, coverages: fullCoverage(6) }),
      ).toBe(2 + 2 + 5);

      // 8 pages 2-up = 4 sides -> even, no single-sided side at all.
      expect(
        sided({ totalPages: 8, pagesPerSlide: 2, coverages: fullCoverage(8) }),
      ).toBe(4 * 2);
    });

    it('applies the odd side once per copy', () => {
      const one = sided({ totalPages: 3, coverages: fullCoverage(3) });
      expect(sided({ totalPages: 3, copies: 7, coverages: fullCoverage(3) })).toBe(
        one * 7,
      );
    });

    it('decides oddness from the selected pages under CUSTOM, not totalPages', () => {
      // 10-page document, 3 pages selected -> 3 sides -> odd.
      expect(
        sided({
          totalPages: 10,
          printPages: 'CUSTOM',
          pageRange: '2-4',
          coverages: fullCoverage(10),
        }),
      ).toBe(2 + 2 + 5);
    });

    it('prices the odd side from its own coverage tier', () => {
      // Tier must still be per-side. Last page at 90% coverage lands in tier 2
      // of the single-sided row, not tier 0.
      const tieredSides: ResolvedRateCard = {
        ...FLAT_CARD,
        rates: {
          ...FLAT_CARD.rates,
          B_W_DOUBLE_SIDED: [2, 2, 2],
          B_W_SINGLE_SIDED: [5, 50, 500],
        },
      };
      expect(
        cost({
          totalPages: 3,
          sides: 'DOUBLE_SIDED',
          rateCard: tieredSides,
          coverages: [0.05, 0.05, 0.9],
        }),
      ).toBe(2 + 2 + 500);
    });

    it('refuses a card with no single-sided row rather than billing it as duplex', () => {
      // Falling back to the duplex rate would silently restore the overcharge
      // this rule exists to remove, and nothing downstream would notice.
      const gappy = {
        ...SIDED_CARD,
        rates: { ...SIDED_CARD.rates, B_W_SINGLE_SIDED: undefined },
      } as unknown as ResolvedRateCard;

      expect(() =>
        cost({
          totalPages: 3,
          sides: 'DOUBLE_SIDED',
          rateCard: gappy,
          coverages: fullCoverage(3),
        }),
      ).toThrow(BadRequestException);
    });

    it('never charges more than printing the same job single-sided', () => {
      // The rule can only ever move a side from the duplex row to the
      // single-sided row, so duplex must stay the cheaper option on any card
      // where duplex is the cheaper rate.
      for (let totalPages = 1; totalPages <= 20; totalPages++) {
        const coverages = fullCoverage(totalPages);
        expect(sided({ totalPages, coverages })).toBeLessThanOrEqual(
          cost({ totalPages, sides: 'SINGLE_SIDED', rateCard: SIDED_CARD, coverages }),
        );
      }
    });
  });

  describe('pagesPerSlide (N-up)', () => {
    it('halves the printed sides at 2-up', () => {
      expect(
        cost({ totalPages: 8, pagesPerSlide: 2, coverages: fullCoverage(8) }),
      ).toBe(4 * 2);
    });

    it('rounds a non-divisible page count up to a whole side', () => {
      // 9 pages 4-up = 3 sides (4 + 4 + 1), not 2.25.
      expect(
        cost({ totalPages: 9, pagesPerSlide: 4, coverages: fullCoverage(9) }),
      ).toBe(3 * 2);
    });

    it('charges a full side for a partial final slide at 6-up', () => {
      // 7 pages 6-up = 2 sides.
      expect(
        cost({ totalPages: 7, pagesPerSlide: 6, coverages: fullCoverage(7) }),
      ).toBe(2 * 2);
    });

    it.each([1, 2, 4, 6])(
      'never prices below one side at %i-up',
      (pagesPerSlide) => {
        expect(cost({ totalPages: 1, pagesPerSlide, coverages: [1] })).toBe(2);
      },
    );

    it('refuses pagesPerSlide = 0 rather than looping forever', () => {
      // `i += 0` in the grouping loop never terminates; the guard has to come
      // before it, so this test failing means a hung request, not a wrong price.
      expect(() => cost({ totalPages: 5, pagesPerSlide: 0 })).toThrow(
        BadRequestException,
      );
    });

    it('refuses a negative pagesPerSlide', () => {
      expect(() => cost({ totalPages: 5, pagesPerSlide: -2 })).toThrow(
        BadRequestException,
      );
    });

    it('refuses a fractional pagesPerSlide', () => {
      expect(() => cost({ totalPages: 5, pagesPerSlide: 1.5 })).toThrow(
        BadRequestException,
      );
    });

    it(`refuses pagesPerSlide above the ${MAX_PAGES_PER_SLIDE} cap (unbounded discount)`, () => {
      expect(() =>
        cost({ totalPages: 500, pagesPerSlide: MAX_PAGES_PER_SLIDE + 1 }),
      ).toThrow(BadRequestException);
      expect(
        cost({
          totalPages: 500,
          pagesPerSlide: MAX_PAGES_PER_SLIDE,
          coverages: fullCoverage(500),
        }),
      ).toBeGreaterThan(0);
    });
  });

  describe('totalPages and copies', () => {
    it.each([0, -1, 1.5, NaN, Infinity])(
      'refuses totalPages = %p',
      (totalPages) => {
        expect(() => cost({ totalPages })).toThrow(BadRequestException);
      },
    );

    it.each([0, -1, 2.5, NaN, Infinity])('refuses copies = %p', (copies) => {
      expect(() => cost({ copies })).toThrow(BadRequestException);
    });
  });

  describe('printPages', () => {
    it('ignores pageRange when printPages is ALL', () => {
      expect(
        cost({
          totalPages: 10,
          printPages: 'ALL',
          pageRange: '1-2',
          coverages: fullCoverage(10),
        }),
      ).toBe(20);
    });

    it('refuses an unrecognised printPages value', () => {
      // Previously anything that was not the literal 'ALL' fell through to the
      // pageRange branch and, with no range, priced at 0.
      expect(() => cost({ printPages: 'SOME' })).toThrow(BadRequestException);
    });

    it('refuses CUSTOM with no pageRange rather than charging 0', () => {
      expect(() => cost({ totalPages: 10, printPages: 'CUSTOM' })).toThrow(
        BadRequestException,
      );
    });

    it('prices only the selected pages under CUSTOM', () => {
      expect(
        cost({
          totalPages: 10,
          printPages: 'CUSTOM',
          pageRange: '1-3',
          coverages: fullCoverage(10),
        }),
      ).toBe(6);
    });
  });

  describe('coverages', () => {
    // With a flat rate card the tier cannot be observed through the price, so
    // these assert the tier boundary via a stubbed card would be brittle;
    // instead they pin the *normalisation* behaviour that feeds the tier, which
    // is where the real bugs were.
    it('accepts a coverages array shorter than the page count', () => {
      // Missing entries default to full coverage, not to the cheapest tier.
      expect(cost({ totalPages: 5, coverages: [0.1, 0.2] })).toBe(10);
    });

    it('accepts a coverages array longer than the page count', () => {
      expect(cost({ totalPages: 2, coverages: fullCoverage(9) })).toBe(4);
    });

    it('accepts an empty coverages array', () => {
      expect(cost({ totalPages: 4, coverages: [] })).toBe(8);
    });

    it.each([
      ['null', [null]],
      ['undefined', [undefined]],
      ['NaN', [NaN]],
      ['negative', [-0.5]],
      ['above 1', [7]],
      ['a string', ['0.5']],
    ])('prices a finite amount when a coverage entry is %s', (_label, covs) => {
      const result = cost({
        totalPages: 1,
        coverages: covs as unknown as number[],
      });
      expect(Number.isFinite(result)).toBe(true);
      expect(result).toBe(2);
    });

    it('never produces NaN from a corrupt coverages array', () => {
      const result = cost({
        totalPages: 3,
        pagesPerSlide: 2,
        coverages: [null, NaN, undefined] as unknown as number[],
      });
      expect(Number.isNaN(result)).toBe(false);
      expect(result).toBeGreaterThan(0);
    });
  });

  describe('invariants', () => {
    const grid = {
      totalPages: [1, 2, 3, 7, 25],
      copies: [1, 2, 5],
      sides: ['SINGLE_SIDED', 'DOUBLE_SIDED'],
      printColor: ['B_W', 'COLOR'],
      pagesPerSlide: [1, 2, 4, 6],
    };

    const everyCombination = () => {
      const out: Array<Parameters<typeof calculateCostWithCoverages>[0]> = [];
      for (const totalPages of grid.totalPages)
        for (const copies of grid.copies)
          for (const sides of grid.sides)
            for (const printColor of grid.printColor)
              for (const pagesPerSlide of grid.pagesPerSlide)
                out.push({
                  totalPages,
                  copies,
                  sides,
                  printColor,
                  printPages: 'ALL',
                  pagesPerSlide,
                  coverages: fullCoverage(totalPages),
                  rateCard: FLAT_CARD,
                });
      return out;
    };

    it('is always finite and strictly positive for every valid combination', () => {
      for (const input of everyCombination()) {
        const result = calculateCostWithCoverages(input);
        expect(Number.isFinite(result)).toBe(true);
        expect(result).toBeGreaterThan(0);
      }
    });

    it('is monotonically non-decreasing in page count', () => {
      for (const pagesPerSlide of grid.pagesPerSlide) {
        let previous = 0;
        for (let totalPages = 1; totalPages <= 40; totalPages++) {
          const current = cost({
            totalPages,
            pagesPerSlide,
            coverages: fullCoverage(totalPages),
          });
          expect(current).toBeGreaterThanOrEqual(previous);
          previous = current;
        }
      }
    });

    it('is monotonically increasing in copies', () => {
      let previous = 0;
      for (let copies = 1; copies <= 20; copies++) {
        const current = cost({
          totalPages: 6,
          copies,
          coverages: fullCoverage(6),
        });
        expect(current).toBeGreaterThan(previous);
        previous = current;
      }
    });

    it('never charges less for COLOR than for B_W on identical input', () => {
      for (const totalPages of grid.totalPages) {
        const bw = cost({ totalPages, coverages: fullCoverage(totalPages) });
        const color = cost({
          totalPages,
          printColor: 'COLOR',
          coverages: fullCoverage(totalPages),
        });
        expect(color).toBeGreaterThanOrEqual(bw);
      }
    });

    it('never charges more for a subset of pages than for ALL', () => {
      const all = cost({ totalPages: 10, coverages: fullCoverage(10) });
      const subset = cost({
        totalPages: 10,
        printPages: 'CUSTOM',
        pageRange: '2-5',
        coverages: fullCoverage(10),
      });
      expect(subset).toBeLessThanOrEqual(all);
    });

    it('never charges more for N-up than for 1-up', () => {
      const oneUp = cost({ totalPages: 12, coverages: fullCoverage(12) });
      for (const pagesPerSlide of [2, 4, 6]) {
        expect(
          cost({ totalPages: 12, pagesPerSlide, coverages: fullCoverage(12) }),
        ).toBeLessThanOrEqual(oneUp);
      }
    });
  });

  describe('platform fee', () => {
    it('is not included in a per-print cost', () => {
      // The fee is an order-level column (PrintOrder.platformFee), added once by
      // PrintOrderService and priced from the persisted row by PaymentsService.
      // Baking it in here would charge it once per print instead.
      expect(cost({ totalPages: 1 })).toBe(2);
      expect(cost({ totalPages: 1 }) % 2).toBe(0);
    });

    it('is ignored here even when the card carries a large one', () => {
      const expensiveFee = { ...FLAT_CARD, platformFee: 500 };
      expect(cost({ totalPages: 1, rateCard: expensiveFee })).toBe(
        cost({ totalPages: 1 }),
      );
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // The rate card is data now. These cases are the ones that could not exist
  // while it was a constant: what happens when it changes, and what happens
  // when it is wrong.
  // ───────────────────────────────────────────────────────────────────────────
  describe('dynamic rate card', () => {
    it('charges the rate of the tier a page falls in', () => {
      // 5% -> tier 0, 30% -> tier 1, 90% -> tier 2, against 10%/50% cutoffs.
      const at = (coverage: number) =>
        cost({ coverages: [coverage], rateCard: TIERED_CARD });

      expect(at(0.05)).toBe(1);
      expect(at(0.3)).toBe(10);
      expect(at(0.9)).toBe(100);
    });

    it('moves a page between tiers when the cutoffs move', () => {
      // Same 30% page, priced at tier 1 by the default cutoffs and at tier 0
      // once tier 0 is widened past it. This is what editing the boundaries
      // through the API is for.
      expect(cost({ coverages: [0.3], rateCard: TIERED_CARD })).toBe(10);
      expect(
        cost({
          coverages: [0.3],
          rateCard: { ...TIERED_CARD, tier0MaxPct: 40 },
        }),
      ).toBe(1);
    });

    it('prices at the boundary inclusively, on the cheaper side', () => {
      expect(cost({ coverages: [0.1], rateCard: TIERED_CARD })).toBe(1);
      expect(cost({ coverages: [0.11], rateCard: TIERED_CARD })).toBe(10);
      expect(cost({ coverages: [0.5], rateCard: TIERED_CARD })).toBe(10);
      expect(cost({ coverages: [0.51], rateCard: TIERED_CARD })).toBe(100);
    });

    it('refuses a card missing the combination being priced', () => {
      // PricingService.activate will not publish such a card. If one reaches
      // here anyway, the job is refused rather than priced at 0 — the same rule
      // that replaced the old `?? 0`.
      const gappy = {
        ...FLAT_CARD,
        rates: { ...FLAT_CARD.rates, COLOR_DOUBLE_SIDED: undefined },
      } as unknown as ResolvedRateCard;

      expect(() =>
        cost({
          printColor: 'COLOR',
          sides: 'DOUBLE_SIDED',
          rateCard: gappy,
        }),
      ).toThrow(BadRequestException);
    });

    it('is unaffected by a later edit to the card it was given', () => {
      // The resolved card is a plain value, not a live handle to the row, so a
      // price change mid-order cannot rewrite what an earlier line item cost.
      const card: ResolvedRateCard = {
        ...FLAT_CARD,
        rates: { ...FLAT_CARD.rates },
      };
      const before = cost({ rateCard: card });
      card.rates.B_W_SINGLE_SIDED = [99, 99, 99];

      expect(before).toBe(2);
      expect(cost({ rateCard: card })).toBe(99);
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Sheets, not sides. This number is checked against the printer's loaded paper
// at order placement and decremented from it once the order prints, so it has
// to describe the tray rather than the bill: a duplex job costs twice as many
// sides as it does sheets.
// ─────────────────────────────────────────────────────────────────────────────
describe('sheetsForPrint', () => {
  const sheetBase = {
    totalPages: 1,
    copies: 1,
    sides: 'SINGLE_SIDED',
    printPages: 'ALL',
    pagesPerSlide: 1,
  };

  type SheetInput = Parameters<typeof sheetsForPrint>[0];

  const sheets = (overrides: Partial<SheetInput> = {}) =>
    sheetsForPrint({ ...sheetBase, ...overrides } as SheetInput);

  it('is one sheet per page single-sided', () => {
    expect(sheets({ totalPages: 5 })).toBe(5);
  });

  it('halves a duplex job, because two sides share one sheet', () => {
    expect(sheets({ totalPages: 10, sides: 'DOUBLE_SIDED' })).toBe(5);
  });

  it('rounds an odd duplex job up — the blank back still costs a sheet', () => {
    expect(sheets({ totalPages: 3, sides: 'DOUBLE_SIDED' })).toBe(2);
    expect(sheets({ totalPages: 1, sides: 'DOUBLE_SIDED' })).toBe(1);
  });

  it('reproduces the worked example: a 5-page order plus its banner is 6', () => {
    expect(sheets({ totalPages: 5 }) + BANNER_SHEETS).toBe(6);
  });

  it('counts N-up sides, not pages', () => {
    // 8 pages 2-up = 4 sides = 4 sheets single-sided, 2 sheets duplex.
    expect(sheets({ totalPages: 8, pagesPerSlide: 2 })).toBe(4);
    expect(
      sheets({ totalPages: 8, pagesPerSlide: 2, sides: 'DOUBLE_SIDED' }),
    ).toBe(2);

    // 9 pages 4-up = 3 sides -> 2 sheets duplex.
    expect(
      sheets({ totalPages: 9, pagesPerSlide: 4, sides: 'DOUBLE_SIDED' }),
    ).toBe(2);
  });

  it('multiplies by copies', () => {
    expect(sheets({ totalPages: 3, copies: 4 })).toBe(12);
    // Rounds per copy, not once at the end: 4 copies of a 2-sheet duplex job is
    // 8 sheets, not ceil(4 * 3 / 2) = 6. Each copy gets its own blank back.
    expect(sheets({ totalPages: 3, copies: 4, sides: 'DOUBLE_SIDED' })).toBe(8);
  });

  it('counts only the pages CUSTOM selects', () => {
    expect(
      sheets({ totalPages: 10, printPages: 'CUSTOM', pageRange: '2-4' }),
    ).toBe(3);
  });

  it('agrees with pricing about which pages are printed', () => {
    // Both go through selectPageIndices, so an out-of-range CUSTOM expression
    // must be refused by both rather than reserving paper for a job that will
    // not be priced.
    const bad = { totalPages: 3, printPages: 'CUSTOM', pageRange: '900-999' };
    expect(() => sheets(bad)).toThrow(BadRequestException);
    expect(() => cost({ ...bad, coverages: fullCoverage(3) })).toThrow(
      BadRequestException,
    );
  });

  it.each([0, -1, 1.5, NaN, Infinity])('refuses totalPages = %p', (totalPages) => {
    expect(() => sheets({ totalPages })).toThrow(BadRequestException);
  });

  it.each([0, -1, 2.5, NaN, Infinity])('refuses copies = %p', (copies) => {
    expect(() => sheets({ copies })).toThrow(BadRequestException);
  });

  it('refuses an unsupported sides value rather than guessing', () => {
    expect(() => sheets({ sides: 'TRIPLE_SIDED' })).toThrow(
      BadRequestException,
    );
  });

  it('refuses a pagesPerSlide pricing would refuse', () => {
    expect(() => sheets({ pagesPerSlide: 0 })).toThrow(BadRequestException);
    expect(() => sheets({ pagesPerSlide: MAX_PAGES_PER_SLIDE + 1 })).toThrow(
      BadRequestException,
    );
  });

  it('is never zero for a job that costs money', () => {
    // A 0-sheet job would reserve no paper and pass every stock check.
    for (const sides of ['SINGLE_SIDED', 'DOUBLE_SIDED']) {
      for (let totalPages = 1; totalPages <= 30; totalPages++) {
        for (const pagesPerSlide of [1, 2, 4, 6, 16]) {
          expect(
            sheets({ totalPages, sides, pagesPerSlide }),
          ).toBeGreaterThanOrEqual(1);
        }
      }
    }
  });

  it('never consumes more sheets than sides printed', () => {
    for (let totalPages = 1; totalPages <= 30; totalPages++) {
      const single = sheets({ totalPages });
      const double = sheets({ totalPages, sides: 'DOUBLE_SIDED' });
      expect(double).toBeLessThanOrEqual(single);
      expect(double).toBe(Math.ceil(single / 2));
    }
  });
});

describe('parsePageRange', () => {
  const parse = (range: string | null | undefined, totalPages = 10) =>
    parsePageRange(range, totalPages);

  describe('accepted forms', () => {
    it('parses a closed range inclusively', () => {
      expect(parse('1-3')).toEqual([0, 1, 2]);
    });

    it('parses a comma list', () => {
      expect(parse('1,3,5')).toEqual([0, 2, 4]);
    });

    it('parses a single page', () => {
      expect(parse('7')).toEqual([6]);
    });

    it('parses an open-ended range as "to the last page"', () => {
      expect(parse('8-', 10)).toEqual([7, 8, 9]);
    });

    it('parses a leading-dash range as "from the first page"', () => {
      expect(parse('-3', 10)).toEqual([0, 1, 2]);
    });

    it('mixes forms in one expression', () => {
      expect(parse('1,3-5,9', 10)).toEqual([0, 2, 3, 4, 8]);
    });

    it('ignores whitespace', () => {
      expect(parse(' 1 - 3 , 5 ')).toEqual([0, 1, 2, 4]);
    });

    it('deduplicates overlapping ranges rather than double-charging', () => {
      expect(parse('1-5,3-7', 10)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    });

    it('deduplicates a page listed twice', () => {
      expect(parse('4,4,4')).toEqual([3]);
    });

    it('returns indices in ascending order regardless of input order', () => {
      expect(parse('9,2,5')).toEqual([1, 4, 8]);
    });

    it('clamps a range end beyond the document to the last page', () => {
      expect(parse('1-999', 3)).toEqual([0, 1, 2]);
    });

    it('drops a single page number beyond the document but keeps the rest', () => {
      expect(parse('2,50', 3)).toEqual([1]);
    });

    it('selects the whole document when the range covers it', () => {
      expect(parse('1-3', 3)).toEqual([0, 1, 2]);
    });
  });

  describe('rejected forms — each must be a 400, never a silent 0-price', () => {
    it.each([
      ['empty string', ''],
      ['whitespace only', '   '],
      ['null', null],
      ['undefined', undefined],
      ['non-numeric', 'abc'],
      ['bare dash', '-'],
      ['double dash', '--'],
      ['trailing comma (empty token)', '1,'],
      ['leading comma (empty token)', ',1'],
      ['empty token in the middle', '1,,3'],
      ['inverted range', '3-1'],
      ['zero start', '0-5'],
      ['zero page', '0'],
      ['zero open-ended', '0-'],
      ['zero leading-dash', '-0'],
      ['negative-looking', '1--3'],
      ['three-part range', '1-2-3'],
      ['decimal page', '1.5'],
      ['decimal range', '1-2.5'],
      ['letters in a range', '1-a'],
      ['roman numerals', 'iv'],
      ['expression', '1+2'],
      ['semicolon separator', '1;3'],
      ['out-of-range single page only', '900'],
      ['out-of-range range only', '900-999'],
    ])('rejects %s', (_label, range) => {
      expect(() => parse(range as string, 10)).toThrow(BadRequestException);
    });

    it('rejects a valid token mixed with an invalid one (fails closed)', () => {
      // Silently keeping the parseable half would charge for fewer pages than
      // the customer asked for and print who-knows-what.
      expect(() => parse('1-3,abc')).toThrow(BadRequestException);
    });

    it('rejects an inverted range even when another token is valid', () => {
      expect(() => parse('1-3,9-4')).toThrow(BadRequestException);
    });

    it('rejects a range against an invalid totalPages', () => {
      expect(() => parsePageRange('1-3', 0)).toThrow(BadRequestException);
    });

    it('names the offending token in the message', () => {
      expect(() => parse('1-3,abc')).toThrow(/abc/);
    });

    it('never returns an empty selection', () => {
      const inputs = ['1-3', '1,3,5', '8-', '-3', '1-999', '2,50'];
      for (const input of inputs) {
        expect(parse(input, 10).length).toBeGreaterThan(0);
      }
    });
  });
});

/**
 * The breakdown behind the number — what the admin order screen renders to
 * answer "why does this cost this much".
 *
 * The contract worth defending is that it is not a *second* pricing engine:
 * `calculateCostWithCoverages` is a read of `.total`, so every price assertion
 * in the block above is already a test of this function. What is left to prove
 * is that the per-side detail describes the same arithmetic — the tier each
 * side landed in, the row it billed from, and the pages that made up its
 * coverage.
 */
describe('explainCostWithCoverages', () => {
  const explain = (overrides: Partial<CostInput> = {}) =>
    explainCostWithCoverages({ ...base, ...overrides } as CostInput);

  it('totals exactly what the money function charges', () => {
    const input = {
      totalPages: 7,
      copies: 3,
      sides: 'DOUBLE_SIDED',
      coverages: [0.05, 0.6, 0.2, 0.9, 0.05, 0.3, 0.7],
      rateCard: SIDED_CARD,
    };

    expect(explain(input).total).toBe(cost(input));
  });

  it('tiers each side from its own page coverage', () => {
    const result = explain({
      totalPages: 3,
      coverages: [0.05, 0.2, 0.6],
      rateCard: TIERED_CARD,
    });

    expect(result.sides.map((s) => s.tier)).toEqual([0, 1, 2]);
    expect(result.sides.map((s) => s.rate)).toEqual([1, 10, 100]);
    expect(result.costPerCopy).toBe(111);
  });

  it('names the source pages laid onto each side under N-up', () => {
    const result = explain({
      totalPages: 5,
      pagesPerSlide: 2,
      coverages: fullCoverage(5),
    });

    expect(result.sides.map((s) => s.pages)).toEqual([[1, 2], [3, 4], [5]]);
  });

  it('reports the odd last side of a duplex job as billed single-sided', () => {
    const result = explain({
      totalPages: 3,
      sides: 'DOUBLE_SIDED',
      coverages: fullCoverage(3),
      rateCard: SIDED_CARD,
    });

    expect(result.lastSideBilledSingle).toBe(true);
    expect(result.sides.map((s) => s.ratedAs)).toEqual([
      'DOUBLE_SIDED',
      'DOUBLE_SIDED',
      'SINGLE_SIDED',
    ]);
    // The blank-backed sheet bills from the single-sided row: 2 + 2 + 5.
    expect(result.costPerCopy).toBe(9);
  });

  it('reports a page charged at the unknown-coverage default as unmeasured', () => {
    const result = explain({
      totalPages: 3,
      // Only the first page was measured; the rest are missing entirely.
      coverages: [0.05],
      rateCard: TIERED_CARD,
    });

    expect(result.pageCoveragePct).toEqual([5, 100, 100]);
    expect(result.pageCoverageKnown).toEqual([true, false, false]);
    // Missing coverage is charged top tier, not cheapest — the point of the
    // default. This is what makes an inflated price explainable after the fact.
    expect(result.sides.map((s) => s.tier)).toEqual([0, 2, 2]);
  });

  it('lists only the pages a custom range actually prints', () => {
    const result = explain({
      totalPages: 10,
      printPages: 'CUSTOM',
      pageRange: '2-4,9',
      coverages: fullCoverage(10),
    });

    expect(result.selectedPages).toEqual([2, 3, 4, 9]);
    expect(result.sides).toHaveLength(4);
    // Coverage is still reported for the whole document, not just the selection.
    expect(result.pageCoveragePct).toHaveLength(10);
  });

  it('counts sheets, not sides, for a duplex job', () => {
    const result = explain({
      totalPages: 5,
      sides: 'DOUBLE_SIDED',
      coverages: fullCoverage(5),
    });

    expect(result.sides).toHaveLength(5);
    expect(result.sheetsPerCopy).toBe(3);
    expect(result.sheetsPerCopy).toBe(
      sheetsForPrint({
        totalPages: 5,
        copies: 1,
        sides: 'DOUBLE_SIDED',
        printPages: 'ALL',
        pagesPerSlide: 1,
      }),
    );
  });

  it('refuses what pricing refuses, rather than explaining a made-up price', () => {
    expect(() =>
      explain({ totalPages: 3, printPages: 'CUSTOM', pageRange: '900-999' }),
    ).toThrow(BadRequestException);
  });
});

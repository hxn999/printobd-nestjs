import { BadRequestException } from '@nestjs/common';

// ─────────────────────────────────────────────────────────────────────────────
// Rate Card  (Tk per printed side)
// Keys: `${printColor}_${sides}`  →  [tier0, tier1, tier2]
// Tiers index the coverage cutoffs carried on the card itself.
//
// The card used to be a constant here. It now lives in the database and is
// edited through /api/pricing, so it arrives as an argument — but the pricing
// itself stays a pure function of (job, card), with no I/O and no ambient
// state, which is what keeps it exhaustively testable.
// ─────────────────────────────────────────────────────────────────────────────
export type RateCardKey =
  | 'B_W_SINGLE_SIDED'
  | 'B_W_DOUBLE_SIDED'
  | 'COLOR_SINGLE_SIDED'
  | 'COLOR_DOUBLE_SIDED';

/**
 * A rate card flattened into the shape pricing needs: plain numbers, no
 * `Decimal`, no relation rows. `PricingService.getActiveCard` is the only place
 * that builds one, and it is also where a card that cannot price every job is
 * refused — everything below may assume the tiers array has three entries.
 */
export type ResolvedRateCard = {
  /** The `RateCard.id` these rates came from, stamped onto the priced order. */
  id: number;
  /** Flat fee (Tk) charged once per order, on top of print costs. */
  platformFee: number;
  /** `<= tier0MaxPct` is tier 0, `<= tier1MaxPct` is tier 1, above is tier 2. */
  tier0MaxPct: number;
  tier1MaxPct: number;
  rates: Record<RateCardKey, [number, number, number]>;
};

/**
 * Upper bound on N-up layout. Also a cost floor: `pagesPerSlide` divides the
 * per-side charge, so an unbounded value is an unbounded discount.
 *
 * Deliberately still a constant while the rates are not: this one is also a
 * `CreatePrintOrderDto` validation bound, so making it editable would let a
 * pricing change widen what the API accepts.
 */
export const MAX_PAGES_PER_SLIDE = 16;

/** Coverage assumed for a page the worker reported nothing usable for. */
const UNKNOWN_COVERAGE_PCT = 100;

/**
 * Sheets consumed by the banner the client prints ahead of every order — the
 * separator carrying `PrintOrder.serialNo`.
 *
 * Per *order*, not per print: there is one serial and one banner however many
 * files the order names.
 */
export const BANNER_SHEETS = 1;

/** Map ink coverage percentage to rate tier index (0, 1, or 2). */
function coverageTier(
  coveragePct: number,
  tier0MaxPct: number,
  tier1MaxPct: number,
): 0 | 1 | 2 {
  if (coveragePct <= tier0MaxPct) return 0;
  if (coveragePct <= tier1MaxPct) return 1;
  return 2;
}

function assertPositiveInt(value: number, field: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new BadRequestException(`${field} must be a positive integer`);
  }
}

/**
 * Parse a page-range expression into 0-based page indices.
 *
 * Every token must be well-formed and must select at least one page that
 * actually exists. An unparseable or out-of-range expression is a
 * `BadRequestException` — never an empty selection, because an empty selection
 * prices the print at 0 Tk while the job still carries a page range the printer
 * may well print in full (docs/hardening-plan.md, Tier 4).
 *
 * Accepted token forms: `5`, `2-7`, `3-` (to the end), `-4` (from the start).
 * Ends are clamped to `totalPages`; starts are not — `0-5` is rejected rather
 * than silently read as index -1.
 */
export function parsePageRange(
  pageRange: string | null | undefined,
  totalPages: number,
): number[] {
  assertPositiveInt(totalPages, 'totalPages');

  if (typeof pageRange !== 'string' || pageRange.trim() === '') {
    throw new BadRequestException(
      'pageRange is required when printPages is CUSTOM',
    );
  }

  const selectedSet = new Set<number>();
  const compact = pageRange.replace(/\s/g, '');

  for (const token of compact.split(',')) {
    let m: RegExpMatchArray | null;

    if (token === '') {
      throw new BadRequestException(`Invalid page range: "${pageRange}"`);
    }

    if ((m = token.match(/^(\d+)-(\d+)$/))) {
      const start = parseInt(m[1], 10);
      const rawEnd = parseInt(m[2], 10);
      if (start < 1 || rawEnd < start) {
        throw new BadRequestException(`Invalid page range: "${token}"`);
      }
      const end = Math.min(rawEnd, totalPages);
      for (let i = start; i <= end; i++) selectedSet.add(i - 1);
    } else if ((m = token.match(/^(\d+)-$/))) {
      const start = parseInt(m[1], 10);
      if (start < 1) {
        throw new BadRequestException(`Invalid page range: "${token}"`);
      }
      for (let i = start; i <= totalPages; i++) selectedSet.add(i - 1);
    } else if ((m = token.match(/^-(\d+)$/))) {
      const rawEnd = parseInt(m[1], 10);
      if (rawEnd < 1) {
        throw new BadRequestException(`Invalid page range: "${token}"`);
      }
      const end = Math.min(rawEnd, totalPages);
      for (let i = 1; i <= end; i++) selectedSet.add(i - 1);
    } else if ((m = token.match(/^(\d+)$/))) {
      const n = parseInt(m[1], 10);
      if (n < 1) {
        throw new BadRequestException(`Invalid page range: "${token}"`);
      }
      if (n <= totalPages) selectedSet.add(n - 1);
    } else {
      throw new BadRequestException(`Invalid page range: "${token}"`);
    }
  }

  if (selectedSet.size === 0) {
    // Every token parsed but none of them named a page that exists — e.g.
    // "900-999" on a 3-page file. Charging 0 for that is the same bug as
    // failing to parse it at all.
    throw new BadRequestException(
      `Page range "${pageRange}" selects no page of this ${totalPages}-page document`,
    );
  }

  return Array.from(selectedSet).sort((a, b) => a - b);
}

/**
 * The 0-based page indices a job actually prints.
 *
 * Shared by pricing and by `sheetsForPrint` deliberately: the paper check at
 * order placement and the price charged for the same order must be counting the
 * same pages. Two copies of this branch would be two things to keep in step.
 */
function selectPageIndices(
  printPages: string,
  pageRange: string | null | undefined,
  totalPages: number,
): number[] {
  if (printPages === 'ALL') {
    const all: number[] = [];
    for (let i = 0; i < totalPages; i++) all.push(i);
    return all;
  }
  if (printPages === 'CUSTOM') {
    return parsePageRange(pageRange, totalPages);
  }
  throw new BadRequestException(`Unsupported printPages: "${printPages}"`);
}

/**
 * How many physical sides a job puts ink on, after N-up grouping.
 *
 * `pagesPerSlide` pages share one side, and a partial final slide still costs a
 * whole side — 9 pages 4-up is 3 sides, not 2.25.
 */
function physicalSideCount(
  selectedPageCount: number,
  pagesPerSlide: number,
): number {
  return Math.ceil(selectedPageCount / pagesPerSlide);
}

/**
 * Normalise the worker's per-page ink coverage into 0–100 percentages.
 *
 * Coverages arrive as 0–1 fractions (e.g. 0.1627). Anything that is not a
 * finite fraction in that window is treated as *unknown* and defaults to full
 * coverage — the most expensive tier. Defaulting the other way would make a
 * corrupt or truncated coverage array the cheapest possible input, and
 * `Math.round(null * 100)` used to land on exactly that: tier 0.
 */
function normaliseCoverages(coverages: unknown[]): number[] {
  return coverages.map((c) => {
    if (typeof c !== 'number' || !Number.isFinite(c) || c < 0) {
      return UNKNOWN_COVERAGE_PCT;
    }
    return Math.min(Math.round(c * 100), UNKNOWN_COVERAGE_PCT);
  });
}

/**
 * One physical side of paper, as it was priced.
 *
 * The unit pricing actually works in — not a source page. Under N-up several
 * source pages share a side; under duplex two sides share a sheet. Any
 * explanation of a price that talks in source pages is therefore wrong for
 * exactly the jobs where someone bothers to ask.
 */
export type PricedSide = {
  /** 1-based position of this side within the document, in print order. */
  side: number;
  /**
   * The 1-based source pages laid onto this side — `pagesPerSlide` of them,
   * or fewer on a partial final slide.
   */
  pages: number[];
  /**
   * The coverage this side was tiered on: the sum of its pages' coverages
   * divided by `pagesPerSlide` — **not** by how many pages actually landed on
   * it. A partial final slide is therefore cheaper than a full one, which is
   * the behaviour customers were charged under and is reproduced here rather
   * than tidied up.
   */
  coveragePct: number;
  tier: 0 | 1 | 2;
  /**
   * The rate row this side billed from. `SINGLE_SIDED` on the last side of an
   * odd-length duplex job — that sheet has a blank back and went through the
   * machine single-sided.
   */
  ratedAs: 'SINGLE_SIDED' | 'DOUBLE_SIDED';
  /** Tk charged for this one side, before `copies`. */
  rate: number;
};

/**
 * Everything that went into one line item's price, at the granularity the
 * price was actually computed at.
 *
 * Produced by the same pass that produces the number — see
 * `calculateCostWithCoverages`, which is now this function's `.total`. An
 * explanation derived by a second, parallel implementation would drift from the
 * charge the first time either changed, and the whole point of it is to be
 * answerable about money.
 */
export type CostBreakdown = {
  /** The card these rates came from. */
  rateCardId: number;
  tier0MaxPct: number;
  tier1MaxPct: number;
  /** The `${printColor}_${sides}` row most sides billed from. */
  rateKey: RateCardKey;
  /** That row's three tier prices, Tk per side. */
  rates: [number, number, number];
  totalPages: number;
  /** 1-based source pages this job prints — every page unless `printPages` is CUSTOM. */
  selectedPages: number[];
  /**
   * Normalised 0–100 coverage for every source page, in page order and padded
   * to `totalPages`. This is what pricing saw, not what the worker wrote:
   * anything missing or unparseable reads as `UNKNOWN_COVERAGE_PCT`.
   */
  pageCoveragePct: number[];
  /**
   * `false` where the entry above is the unknown-coverage default rather than a
   * measurement — i.e. where the customer was charged top tier for want of data.
   */
  pageCoverageKnown: boolean[];
  pagesPerSlide: number;
  sides: PricedSide[];
  /** Sheets of paper one copy pulls; duplex puts two sides on one sheet. */
  sheetsPerCopy: number;
  /** Sum of `sides[].rate` — the cost of a single copy. */
  costPerCopy: number;
  copies: number;
  /** `costPerCopy * copies`, unrounded. `Print.cost` is this, rounded. */
  total: number;
  /** True when the odd last side was billed from the single-sided row. */
  lastSideBilledSingle: boolean;
};

/**
 * Calculate cost considering individual page coverage, and show the working.
 *
 * Throws `BadRequestException` on any input it cannot price. It deliberately
 * has no "give up and return 0" path: this function's output *is* the money
 * charged, so a silent 0 is a free print order.
 */
export function explainCostWithCoverages({
  totalPages,
  copies,
  sides,
  printColor,
  printPages,
  pagesPerSlide,
  pageRange = null,
  coverages = [],
  rateCard,
}: {
  totalPages: number;
  copies: number;
  sides: string;
  printColor: string;
  printPages: string;
  pagesPerSlide: number;
  pageRange?: string | null;
  coverages?: number[];
  /** Required. There is no default card: an unpriceable job must not be free. */
  rateCard: ResolvedRateCard;
}): CostBreakdown {
  // ─── 0. Validate everything that divides or multiplies the price ───────────
  assertPositiveInt(totalPages, 'totalPages');
  assertPositiveInt(copies, 'copies');
  // A non-integer or non-positive pagesPerSlide is not merely mispriced: it is
  // the step of the grouping loop below, so 0 or a negative value never
  // terminates it.
  assertPositiveInt(pagesPerSlide, 'pagesPerSlide');
  if (pagesPerSlide > MAX_PAGES_PER_SLIDE) {
    throw new BadRequestException(
      `pagesPerSlide must be at most ${MAX_PAGES_PER_SLIDE}`,
    );
  }

  const key = `${printColor}_${sides}` as RateCardKey;
  const rates = rateCard.rates[key];
  if (!rates) {
    // The old `?? 0` here meant an unknown colour/sides combination printed
    // for free rather than being refused. Now it also covers a card that is
    // missing the entry — which `activate` refuses to publish, so reaching this
    // means either a bad request or a card that bypassed that check.
    throw new BadRequestException(
      `Unsupported print options: printColor="${printColor}", sides="${sides}"`,
    );
  }

  // The odd last side of a duplex job is billed from the single-sided row (see
  // step 3). Resolved here, next to the lookup above and under the same rule: a
  // missing row is a refusal, never a fallback to 0 or to the duplex rate —
  // falling back to the duplex rate would silently restore the bug this exists
  // to fix, and the customer would never know they had been overcharged.
  const isDuplex = sides === 'DOUBLE_SIDED';
  const singleSidedKey = `${printColor}_SINGLE_SIDED` as RateCardKey;
  const singleSidedRates = rateCard.rates[singleSidedKey];
  if (isDuplex && !singleSidedRates) {
    throw new BadRequestException(
      `Unsupported print options: printColor="${printColor}", sides="SINGLE_SIDED" ` +
        `(needed to price the last side of an odd-length double-sided job)`,
    );
  }

  // ─── 1. Determine selected page indices (0-based) ──────────────────────────
  const selectedIndices = selectPageIndices(printPages, pageRange, totalPages);

  const coveragePercents = normaliseCoverages(coverages);

  // ─── 2. Group pages into physical slides (pagesPerSlide pages per side) ────
  const physicalSidesCoverages: number[] = [];
  const sidePageNumbers: number[][] = [];
  for (let i = 0; i < selectedIndices.length; i += pagesPerSlide) {
    const group = selectedIndices.slice(i, i + pagesPerSlide);
    let totalCov = 0;
    for (const idx of group) {
      totalCov += coveragePercents[idx] ?? UNKNOWN_COVERAGE_PCT;
    }
    physicalSidesCoverages.push(totalCov / pagesPerSlide);
    sidePageNumbers.push(group.map((idx) => idx + 1));
  }

  // ─── 3. Charge per printed side, at the rate the side was actually printed at ─
  //    A duplex job puts two sides on one sheet, and every side is charged at
  //    the double-sided rate — except when there is an odd number of them. The
  //    last sheet of an odd-length duplex job has a blank back: it went through
  //    the machine as a single-sided print, so it is billed from the
  //    single-sided row. Charging it as duplex made the customer pay the duplex
  //    rate for a sheet that was never duplexed.
  //
  //    The unit is the *physical side* built above, not `totalPages`: under
  //    N-up, 5 pages 2-up is 3 sides, and it is the 3 that decides oddness.
  //
  //    Tier selection is untouched — the odd side still prices from its own ink
  //    coverage, just against a different row.
  const lastSideIndex = physicalSidesCoverages.length - 1;
  const lastSideIsSingle = isDuplex && physicalSidesCoverages.length % 2 === 1;

  let costPerCopy = 0;
  const pricedSides: PricedSide[] = [];

  for (const [i, cov] of physicalSidesCoverages.entries()) {
    const billedSingle = lastSideIsSingle && i === lastSideIndex;
    const row = billedSingle ? singleSidedRates : rates;
    const tier = coverageTier(cov, rateCard.tier0MaxPct, rateCard.tier1MaxPct);
    const rate = row[tier];
    costPerCopy += rate;
    pricedSides.push({
      side: i + 1,
      pages: sidePageNumbers[i],
      coveragePct: cov,
      tier,
      ratedAs: isDuplex && !billedSingle ? 'DOUBLE_SIDED' : 'SINGLE_SIDED',
      rate,
    });
  }

  return {
    rateCardId: rateCard.id,
    tier0MaxPct: rateCard.tier0MaxPct,
    tier1MaxPct: rateCard.tier1MaxPct,
    rateKey: key,
    rates,
    totalPages,
    selectedPages: selectedIndices.map((idx) => idx + 1),
    pageCoveragePct: Array.from(
      { length: totalPages },
      (_, i) => coveragePercents[i] ?? UNKNOWN_COVERAGE_PCT,
    ),
    pageCoverageKnown: Array.from(
      { length: totalPages },
      (_, i) =>
        coveragePercents[i] !== undefined &&
        coveragePercents[i] !== UNKNOWN_COVERAGE_PCT,
    ),
    pagesPerSlide,
    sides: pricedSides,
    sheetsPerCopy: isDuplex
      ? Math.ceil(physicalSidesCoverages.length / 2)
      : physicalSidesCoverages.length,
    costPerCopy,
    copies,
    // Every copy is the same document, so every copy has the same odd last sheet.
    total: costPerCopy * copies,
    lastSideBilledSingle: lastSideIsSingle,
  };
}

/**
 * Calculate cost considering individual page coverage.
 * Useful for PDFs where coverage varies per page.
 *
 * The money. A thin read of `explainCostWithCoverages` rather than a second
 * implementation — the number charged and the breakdown shown to whoever has to
 * justify it come from the same pass, so they cannot disagree.
 *
 * @returns total cost in Tk (integer-safe float), always > 0
 */
export function calculateCostWithCoverages(args: {
  totalPages: number;
  copies: number;
  sides: string;
  printColor: string;
  printPages: string;
  pagesPerSlide: number;
  pageRange?: string | null;
  coverages?: number[];
  rateCard: ResolvedRateCard;
}): number {
  return explainCostWithCoverages(args).total;
}

/**
 * Sheets of paper one print line item pulls out of the tray.
 *
 * Sheets, not sides: a duplex job prints two sides on one piece of paper, so 10
 * pages duplex empties the tray by 5, not 10. This is the number the printer's
 * `storedPages` is checked against and decremented by, and it has to describe
 * the physical tray rather than the billing unit — pricing counts sides, and
 * conflating the two would over-consume every duplex order by half.
 *
 * Shares `selectPageIndices` and `physicalSideCount` with
 * `calculateCostWithCoverages` on purpose: the pages a customer is charged for
 * and the pages we reserve paper for must be the same pages.
 *
 * Throws `BadRequestException` on the same inputs pricing refuses. It is called
 * on the same request, so a job that cannot be priced never reaches it.
 *
 * Does **not** include the banner — that is `BANNER_SHEETS`, added once per
 * order by the caller, not once per line item.
 */
export function sheetsForPrint({
  totalPages,
  copies,
  sides,
  printPages,
  pagesPerSlide,
  pageRange = null,
}: {
  totalPages: number;
  copies: number;
  sides: string;
  printPages: string;
  pagesPerSlide: number;
  pageRange?: string | null;
}): number {
  assertPositiveInt(totalPages, 'totalPages');
  assertPositiveInt(copies, 'copies');
  assertPositiveInt(pagesPerSlide, 'pagesPerSlide');
  if (pagesPerSlide > MAX_PAGES_PER_SLIDE) {
    throw new BadRequestException(
      `pagesPerSlide must be at most ${MAX_PAGES_PER_SLIDE}`,
    );
  }

  if (sides !== 'SINGLE_SIDED' && sides !== 'DOUBLE_SIDED') {
    // Same rule as pricing: an unrecognised value is refused rather than
    // guessed at. Guessing SINGLE_SIDED here would be the safe direction for
    // paper, but it would also mean this and the price disagreed about the job.
    throw new BadRequestException(`Unsupported sides: "${sides}"`);
  }

  const selectedIndices = selectPageIndices(printPages, pageRange, totalPages);
  const physicalSides = physicalSideCount(
    selectedIndices.length,
    pagesPerSlide,
  );

  // Two sides per sheet when duplexing; the odd last side still needs a whole
  // sheet, so this rounds up — the same sheet the pricing rule above bills at
  // the single-sided rate.
  const sheets =
    sides === 'DOUBLE_SIDED' ? Math.ceil(physicalSides / 2) : physicalSides;

  return sheets * copies;
}

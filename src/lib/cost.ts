import { BadRequestException } from '@nestjs/common';

// ─────────────────────────────────────────────────────────────────────────────
// Rate Card  (Tk per printed side)
// Keys: `${printColor}_${sides}`  →  [tier0, tier1, tier2]
// Tiers: 0 = 0–10%,  1 = 10–50%,  2 = 50–100%  ink coverage
// ─────────────────────────────────────────────────────────────────────────────
type RateCardKey =
  | 'B_W_SINGLE_SIDED'
  | 'B_W_DOUBLE_SIDED'
  | 'COLOR_SINGLE_SIDED'
  | 'COLOR_DOUBLE_SIDED';

const RATE_CARD: Record<RateCardKey, number[]> = {
  B_W_SINGLE_SIDED: [2.0, 2.0, 2.0],
  B_W_DOUBLE_SIDED: [2.0, 2.0, 2.0],
  COLOR_SINGLE_SIDED: [3.0, 3.0, 3.0],
  COLOR_DOUBLE_SIDED: [3.0, 3.0, 3.0],
};

/** Flat platform fee (Tk) charged once per order, on top of print costs. */
export const PLATFORM_FEE = 1;

/**
 * Upper bound on N-up layout. Also a cost floor: `pagesPerSlide` divides the
 * per-side charge, so an unbounded value is an unbounded discount.
 */
export const MAX_PAGES_PER_SLIDE = 16;

/** Coverage assumed for a page the worker reported nothing usable for. */
const UNKNOWN_COVERAGE_PCT = 100;

/** Map ink coverage percentage to rate tier index (0, 1, or 2). */
function coverageTier(coveragePct: number): 0 | 1 | 2 {
  if (coveragePct <= 10) return 0;
  if (coveragePct <= 50) return 1;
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
 * Calculate cost considering individual page coverage.
 * Useful for PDFs where coverage varies per page.
 *
 * Throws `BadRequestException` on any input it cannot price. It deliberately
 * has no "give up and return 0" path: this function's output *is* the money
 * charged, so a silent 0 is a free print order.
 *
 * @returns total cost in Tk (integer-safe float), always > 0
 */
export function calculateCostWithCoverages({
  totalPages,
  copies,
  sides,
  printColor,
  printPages,
  pagesPerSlide,
  pageRange = null,
  coverages = [],
}: {
  totalPages: number;
  copies: number;
  sides: string;
  printColor: string;
  printPages: string;
  pagesPerSlide: number;
  pageRange?: string | null;
  coverages?: number[];
}): number {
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
  const rates = RATE_CARD[key];
  if (!rates) {
    // The old `?? 0` here meant an unknown colour/sides combination printed
    // for free rather than being refused.
    throw new BadRequestException(
      `Unsupported print options: printColor="${printColor}", sides="${sides}"`,
    );
  }

  // ─── 1. Determine selected page indices (0-based) ──────────────────────────
  let selectedIndices: number[];

  if (printPages === 'ALL') {
    selectedIndices = [];
    for (let i = 0; i < totalPages; i++) selectedIndices.push(i);
  } else if (printPages === 'CUSTOM') {
    selectedIndices = parsePageRange(pageRange, totalPages);
  } else {
    throw new BadRequestException(`Unsupported printPages: "${printPages}"`);
  }

  const coveragePercents = normaliseCoverages(coverages);

  // ─── 2. Group pages into physical slides (pagesPerSlide pages per side) ────
  const physicalSidesCoverages: number[] = [];
  for (let i = 0; i < selectedIndices.length; i += pagesPerSlide) {
    const group = selectedIndices.slice(i, i + pagesPerSlide);
    let totalCov = 0;
    for (const idx of group) {
      totalCov += coveragePercents[idx] ?? UNKNOWN_COVERAGE_PCT;
    }
    physicalSidesCoverages.push(totalCov / pagesPerSlide);
  }

  // ─── 3. For DOUBLE_SIDED, pair up physical sides (front + back = 1 sheet) ──
  //    The rate for a sheet is charged once per side actually printed,
  //    but using the double-sided rate — so we keep each side individually.
  let totalCost = 0;

  for (const cov of physicalSidesCoverages) {
    totalCost += rates[coverageTier(cov)];
  }

  return totalCost * copies;
}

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

/** Map ink coverage percentage to rate tier index (0, 1, or 2). */
function coverageTier(coveragePct: number): 0 | 1 | 2 {
  if (coveragePct <= 10) return 0;
  if (coveragePct <= 50) return 1;
  return 2;
}

/**
 * Calculate cost considering individual page coverage.
 * Useful for PDFs where coverage varies per page.
 *
 * @returns total cost in Tk (integer-safe float)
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
  // 1. Determine selected page indices (0-based)
  let selectedIndices: number[] = [];

  if (printPages === 'ALL') {
    for (let i = 0; i < totalPages; i++) selectedIndices.push(i);
  } else if (pageRange) {
    const selectedSet = new Set<number>();
    const s = pageRange.replace(/\s/g, '');
    for (const token of s.split(',')) {
      let m: RegExpMatchArray | null;

      if ((m = token.match(/^(\d+)-(\d+)$/))) {
        const start = parseInt(m[1], 10);
        const end = Math.min(parseInt(m[2], 10), totalPages);
        for (let i = start; i <= end; i++) selectedSet.add(i - 1);
      } else if ((m = token.match(/^(\d+)-$/))) {
        const start = parseInt(m[1], 10);
        for (let i = start; i <= totalPages; i++) selectedSet.add(i - 1);
      } else if ((m = token.match(/^-(\d+)$/))) {
        const end = Math.min(parseInt(m[1], 10), totalPages);
        for (let i = 1; i <= end; i++) selectedSet.add(i - 1);
      } else if ((m = token.match(/^(\d+)$/))) {
        const n = parseInt(m[1], 10);
        if (n >= 1 && n <= totalPages) selectedSet.add(n - 1);
      }
    }
    selectedIndices = Array.from(selectedSet).sort((a, b) => a - b);
  }

  if (selectedIndices.length === 0) return 0;

  // Coverages arrive as 0–1 fractions (e.g. 0.1627); convert to a rounded
  // 0–100 percentage here so coverageTier()'s 10/50 thresholds apply correctly.
  const coveragePercents = coverages.map((c) => Math.round(c * 100));

  // 2. Group pages into physical slides (pagesPerSlide pages per physical side)
  const physicalSidesCoverages: number[] = [];
  for (let i = 0; i < selectedIndices.length; i += pagesPerSlide) {
    const group = selectedIndices.slice(i, i + pagesPerSlide);
    let totalCov = 0;
    for (const idx of group) {
      const cov = coveragePercents[idx] ?? null;
      totalCov += cov ?? 100; // default to full coverage if unknown
    }
    physicalSidesCoverages.push(totalCov / pagesPerSlide);
  }

  // 3. For DOUBLE_SIDED, pair up physical sides (front + back = 1 sheet)
  //    The rate for a sheet is charged once per side actually printed,
  //    but using the double-sided rate — so we keep each side individually.
  const key = `${printColor}_${sides}` as RateCardKey;
  let totalCost = 0;

  for (const cov of physicalSidesCoverages) {
    const tier = coverageTier(cov);
    const rate = RATE_CARD[key]?.[tier] ?? 0;
    totalCost += rate;
  }

  return totalCost * copies;
}

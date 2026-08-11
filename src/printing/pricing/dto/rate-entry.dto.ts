import { IsEnum, IsInt, IsNumber, IsPositive, Max, Min } from 'class-validator';
import { PrintColor, PrintSides } from 'src/generated/prisma/enums';

/**
 * One price in the grid: Tk per printed side for a (colour, sides, tier)
 * combination.
 *
 * `rate` is `@IsPositive`, not `@Min(0)`. A zero rate is a free print, and
 * `cost.ts` is written throughout on the rule that no input may price a job at
 * 0 — a giveaway has to be a deliberate feature elsewhere, not a rate card
 * someone left half-filled.
 */
export class RateEntryDto {
  @IsEnum(PrintColor)
  printColor: PrintColor;

  @IsEnum(PrintSides)
  sides: PrintSides;

  /** Indexes the parent card's coverage cutoffs: 0, 1 or 2. */
  @IsInt()
  @Min(0)
  @Max(2)
  tier: number;

  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  rate: number;
}

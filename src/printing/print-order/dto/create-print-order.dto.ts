import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { MAX_PAGES_PER_SLIDE } from 'src/lib/cost';

/** Bounds one order's work: the scoped file lookup, the pricing loop, the tx. */
export const MAX_PRINTS_PER_ORDER = 50;

export enum PrintSides {
  SINGLE_SIDED = 'SINGLE_SIDED',
  DOUBLE_SIDED = 'DOUBLE_SIDED',
}

export enum PrintColor {
  B_W = 'B_W',
  COLOR = 'COLOR',
}

export enum PrintPages {
  ALL = 'ALL',
  CUSTOM = 'CUSTOM',
}

export class CreatePrintDto {
  @IsInt()
  @Min(1)
  fileProcessId: number;

  @IsString()
  @IsNotEmpty()
  name: string;

  @IsInt()
  @Min(1)
  @IsOptional()
  copies?: number = 1;

  @IsEnum(PrintSides)
  @IsOptional()
  sides?: PrintSides = PrintSides.SINGLE_SIDED;

  @IsEnum(PrintColor)
  @IsOptional()
  printColor?: PrintColor = PrintColor.B_W;

  @IsEnum(PrintPages)
  @IsOptional()
  printPages?: PrintPages = PrintPages.ALL;

  // Shape is checked in src/lib/cost.ts (parsePageRange), which is also where a
  // malformed range becomes a 400. The length cap just bounds the token loop.
  @IsString()
  @MaxLength(200)
  @IsOptional()
  pageRange?: string;

  // Was `@IsNumber()` with no bounds. pagesPerSlide divides the per-side
  // charge and is the step of the grouping loop in calculateCostWithCoverages,
  // so 0 or a negative value did not terminate it and a large one was an
  // unbounded discount.
  @IsInt()
  @Min(1)
  @Max(MAX_PAGES_PER_SLIDE)
  @IsOptional()
  pagesPerSlide?: number = 1;
}

/**
 * Deliberately carries no `userId` and no `anonId`.
 *
 * Both used to be here and were written straight to the row, so a caller could
 * attach an order to any account or any guest session (docs/hardening-plan.md
 * #7). Ownership now comes from `@Owner()` — a verified JWT or the httpOnly
 * guest cookie — and nothing else. Re-adding either field re-opens the hole;
 * `print-order.service.spec.ts` asserts they are absent.
 */
export class CreatePrintOrderDto {
  @IsInt()
  @Min(1)
  printerId: number;

  @IsString()
  @IsNotEmpty()
  name: string;

  // `@ArrayNotEmpty` is load-bearing: an empty array used to create a real
  // order row priced at the platform fee alone, which PaymentsService then
  // refused ("order has no line items") — leaving an orphaned AWAITING_PAYMENT
  // order behind for every empty request. `@ArrayMaxSize` bounds the file
  // lookup, the pricing loop and the transaction.
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(MAX_PRINTS_PER_ORDER)
  @ValidateNested({ each: true })
  @Type(() => CreatePrintDto)
  prints: CreatePrintDto[];
}

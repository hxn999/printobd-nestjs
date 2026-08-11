import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { RateEntryDto } from './rate-entry.dto';

/**
 * Creates a *draft* card. Nothing here can change what customers are charged —
 * only `POST /pricing/rate-cards/:id/activate` does that, and it re-validates
 * the finished card first.
 *
 * Everything is optional because the intended flow is `cloneFromId` + a couple
 * of edits, not retyping twelve prices. A draft is allowed to be incomplete or
 * inconsistent; that is what makes it a draft.
 */
export class CreateRateCardDto {
  /**
   * Copy rates and settings from this card as a starting point. Any field set
   * below overrides the copy.
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  cloneFromId?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  platformFee?: number;

  /** 1..98 — must stay strictly below `tier1MaxPct`; checked on activate. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(98)
  tier0MaxPct?: number;

  /** 2..99 — must stay strictly above `tier0MaxPct`; checked on activate. */
  @IsOptional()
  @IsInt()
  @Min(2)
  @Max(99)
  tier1MaxPct?: number;

  /** Why this version exists. Internal — never returned by the public route. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  /**
   * Capped at 12 because that is the whole grid (2 colours x 2 sides x 3
   * tiers); duplicates within it are rejected by the service rather than
   * silently last-one-wins.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(12)
  @ValidateNested({ each: true })
  @Type(() => RateEntryDto)
  rates?: RateEntryDto[];
}

import { IsInt, IsNotEmpty, Max, Min } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

/**
 * Record a blue banner paper refill. Mirrors `AddPrinterPaperDto` exactly, but
 * against the independent `storedBannerPages` pool: every order draws exactly
 * one banner sheet regardless of how many plain pages it prints, so this stock
 * runs out on its own schedule and needs its own refill endpoint.
 *
 * Relative on purpose, for the same reason as `AddPrinterPaperDto`: this adds,
 * so the arithmetic happens in the database and a concurrent deduction
 * survives it.
 */
export class AddPrinterBannerPaperDto {
  @ApiProperty({
    description:
      'Blue banner sheets to add. Positive; this adds, never sets.',
    minimum: 1,
    maximum: 100000,
    example: 500,
  })
  @IsNotEmpty()
  @IsInt()
  @Min(1)
  @Max(100000)
  addPages: number;
}

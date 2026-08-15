import {
  IsNotEmpty,
  IsString,
  IsInt,
  IsOptional,
  IsEnum,
  Min,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/**
 * Mirrors the Prisma `PrinterState` enum. Declared here rather than imported
 * from the generated client, the same way `CreatePrintOrderDto` mirrors
 * `PrintSides`/`PrintColor` — the DTO is the API's contract and should not move
 * because the schema's generated shape did.
 */
export enum PrinterState {
  ONLINE = 'ONLINE',
  DRAINING = 'DRAINING',
  OFFLINE = 'OFFLINE',
}

export class CreatePrinterDto {
  @ApiProperty({ description: 'Name of the printer' })
  @IsNotEmpty()
  @IsString()
  name: string;

  @ApiProperty({ description: 'ID of the associated printing point' })
  @IsNotEmpty()
  @IsInt()
  printingPointId: number;

  @ApiPropertyOptional({ description: 'ID of the connected user (optional)' })
  @IsOptional()
  @IsInt()
  connectedUserId?: number;

  /**
   * Whether the printer is open for business.
   *
   * `DRAINING` is the everyday "off": it stops new orders while the machine
   * finishes work customers have already paid for. `OFFLINE` also withholds
   * that paid queue from the machine, which strands those customers — there is
   * no refund path in this codebase — so it is for a printer that is genuinely
   * out of service, not for closing time.
   */
  @ApiPropertyOptional({
    description:
      'ONLINE takes orders; DRAINING refuses new orders but finishes the paid queue; OFFLINE also withholds that queue from the machine.',
    enum: PrinterState,
    default: PrinterState.ONLINE,
  })
  @IsOptional()
  @IsEnum(PrinterState)
  state?: PrinterState;

  /**
   * Plain-page sheets currently loaded in the tray. Absolute — this *sets* the
   * count.
   *
   * For an admin correcting a wrong figure. To record a refill use
   * `POST /printer/:id/paper`, which adds instead: an absolute write here can
   * silently undo a deduction that landed between the read and the write.
   */
  @ApiPropertyOptional({
    description:
      'Sheets of plain paper loaded in the tray. Sets the count absolutely; use POST /printer/:id/paper to add to it.',
    minimum: 0,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  storedPlainPages?: number;

  /**
   * Plain-page sheets the printer refuses to go below when accepting orders. 0
   * disables the reserve; the order still has to fit in the paper that is
   * actually there.
   */
  @ApiPropertyOptional({
    description:
      'Reserve floor in plain-page sheets. An order is refused if fulfilling it would leave the tray below this.',
    minimum: 0,
    default: 30,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  minPlainPageThreshold?: number;

  /**
   * Blue banner sheets currently loaded. Absolute — this *sets* the count. See
   * `storedPlainPages`; same caveat, use `POST /printer/:id/banner-paper` to
   * add to it instead.
   */
  @ApiPropertyOptional({
    description:
      'Sheets of blue banner paper loaded. Sets the count absolutely; use POST /printer/:id/banner-paper to add to it.',
    minimum: 0,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  storedBannerPages?: number;

  /**
   * Blue banner sheets the printer refuses to go below when accepting orders.
   * Independent of `minPlainPageThreshold` — every order draws exactly one
   * banner sheet regardless of how many plain pages it prints.
   */
  @ApiPropertyOptional({
    description:
      'Reserve floor in blue banner sheets. An order is refused if fulfilling it would leave the banner stock below this.',
    minimum: 0,
    default: 0,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  minBannerPageThreshold?: number;
}

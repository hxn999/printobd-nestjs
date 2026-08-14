import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { FeedbackTag } from 'src/generated/prisma/client';

/**
 * What the feedback dialog sends. Everything but the rating is optional, and
 * that is the whole design: the dialog is one required tap, because a dialog
 * that asks for more than that does not get answered.
 *
 * Note what is *not* here — `userId` and `anonId`. Ownership is stamped from
 * `@Owner()` in the service and is never accepted from a body (hardening-plan
 * #7); with the global pipe's `forbidNonWhitelisted`, sending either is a 400
 * rather than a silently ignored field.
 */
export class CreateFeedbackDto {
  @ApiProperty({ minimum: 1, maximum: 5, example: 4 })
  @IsInt()
  @Min(1)
  @Max(5)
  rating!: number;

  /**
   * "What could we improve?" — and also where an OTHER tag's detail lands, so
   * the dialog never needs a second text box.
   */
  @ApiPropertyOptional({ maxLength: 2000 })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  message?: string;

  /**
   * The follow-up multi-select. Which tags the client offers depends on the
   * rating, but the server accepts any of them against any rating — see the
   * note on `Feedback.tags` in schema.prisma.
   *
   * `ArrayMaxSize` is the enum's own length: the client renders one branch at a
   * time, so nothing legitimate approaches it, and it stops a caller posting
   * the same tag ten thousand times into a text[] column.
   */
  @ApiPropertyOptional({ enum: FeedbackTag, isArray: true })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(Object.keys(FeedbackTag).length)
  @IsEnum(FeedbackTag, { each: true })
  tags?: FeedbackTag[];

  /**
   * The order this is about. Sent by the post-print dialog, omitted by the
   * always-open form — in which case the service attaches the caller's most
   * recent order itself. An id the caller does not own is a 404.
   */
  @ApiPropertyOptional({ example: 123 })
  @IsOptional()
  @IsInt()
  printOrderId?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isFirstOrder?: boolean;
}

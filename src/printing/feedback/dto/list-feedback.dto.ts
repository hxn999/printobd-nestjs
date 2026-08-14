import { IsInt, IsOptional, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { PaginationQueryDto } from 'src/common/dto/pagination-query.dto';

/**
 * The admin listing's query. Extends the shared pagination DTO rather than
 * redeclaring `page`/`limit`, so this endpoint pages the same way every other
 * listing does.
 */
export class ListFeedbackDto extends PaginationQueryDto {
  /**
   * Narrow to one star rating. The question this exists for is "show me the
   * one-star ones", which is the only reason anyone opens this list in a hurry.
   */
  @ApiPropertyOptional({ minimum: 1, maximum: 5, example: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  rating?: number;
}

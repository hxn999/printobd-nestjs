import { IsArray, IsEnum, IsInt, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';

/**
 * The statuses a printer may *set*. Deliberately narrower than the Prisma enum:
 * `AWAITING_PAYMENT` is omitted on purpose — it is written only on create and
 * left only by a verified payment (docs/hardening-plan.md #5). The `@IsEnum`
 * below is what stops a caller naming it as a target, so this omission is
 * load-bearing, not an oversight.
 */
export enum PrintOrderStatus {
  RECEIVED = 'RECEIVED',
  PRINTED = 'PRINTED',
  SENT = 'SENT',
}

export class OrderStatusUpdateDto {
  @IsInt()
  id: number;

  @IsEnum(PrintOrderStatus)
  status: PrintOrderStatus;
}

export class BulkUpdateOrderStatusDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => OrderStatusUpdateDto)
  orderStatus: OrderStatusUpdateDto[];
}

import { IsArray, IsEnum, IsInt, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';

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

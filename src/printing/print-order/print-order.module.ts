import { Module } from '@nestjs/common';
import { PrintOrderService } from './print-order.service';
import { PrintOrderController } from './print-order.controller';

@Module({
  controllers: [PrintOrderController],
  providers: [PrintOrderService],
})
export class PrintOrderModule {}

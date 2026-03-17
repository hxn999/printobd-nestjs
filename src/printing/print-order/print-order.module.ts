import { Module } from '@nestjs/common';
import { PrintOrderService } from './print-order.service';
import { PrintOrderController } from './print-order.controller';
import { PrismaModule } from 'src/prisma/prisma.module';
import { AuthModule } from 'src/auth/auth.module';
import { ConfigModule } from '@nestjs/config';
import { PaymentsModule } from 'src/payments/payments.module';

@Module({
  imports: [PrismaModule, AuthModule, ConfigModule, PaymentsModule],
  controllers: [PrintOrderController],
  providers: [PrintOrderService],
})
export class PrintOrderModule {}

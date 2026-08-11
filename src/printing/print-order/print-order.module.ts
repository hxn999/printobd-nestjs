import { Module } from '@nestjs/common';
import { PrintOrderService } from './print-order.service';
import { PrintOrderController } from './print-order.controller';
import { PrismaModule } from 'src/prisma/prisma.module';
import { AuthModule } from 'src/auth/auth.module';
import { ConfigModule } from '@nestjs/config';
import { PaymentsModule } from 'src/payments/payments.module';
// For DeviceIdentityService: reporting progress needs the same
// (authenticated printer, reported device id) resolution the device endpoints
// use, and duplicating that lookup is how the two would drift apart.
import { DevicesModule } from 'src/devices/devices.module';
// Prices are database rows now, not constants in src/lib/cost.ts, and
// PricingService is the only thing that turns them into a card cost.ts can use.
import { PricingModule } from 'src/printing/pricing/pricing.module';

@Module({
  imports: [
    PrismaModule,
    AuthModule,
    ConfigModule,
    PaymentsModule,
    DevicesModule,
    PricingModule,
  ],
  controllers: [PrintOrderController],
  providers: [PrintOrderService],
})
export class PrintOrderModule {}

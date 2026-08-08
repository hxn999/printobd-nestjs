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

@Module({
  imports: [PrismaModule, AuthModule, ConfigModule, PaymentsModule, DevicesModule],
  controllers: [PrintOrderController],
  providers: [PrintOrderService],
})
export class PrintOrderModule {}

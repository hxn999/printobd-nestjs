import { Module } from '@nestjs/common';
import { PrinterService } from './printer.service';
import { PrinterController } from './printer.controller';
import { PrismaModule } from 'src/prisma/prisma.module';
// For DeviceIdentityService: the tray and consumption routes resolve
// (authenticated printer, reported device id) the same way every other device
// endpoint does. Duplicating that lookup is how the two would drift apart.
import { DevicesModule } from 'src/devices/devices.module';

@Module({
  controllers: [PrinterController],
  providers: [PrinterService],
  imports: [PrismaModule, DevicesModule],
})
export class PrinterModule {}

import { Module } from '@nestjs/common';
import { PrinterService } from './printer.service';
import { PrinterController } from './printer.controller';
import { PrismaModule } from 'src/prisma/prisma.module';

@Module({
  controllers: [PrinterController],
  providers: [PrinterService],
  imports: [PrismaModule],
})
export class PrinterModule {}

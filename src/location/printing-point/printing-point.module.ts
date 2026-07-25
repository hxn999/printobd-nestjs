import { Module } from '@nestjs/common';
import { PrintingPointService } from './printing-point.service';
import { PrintingPointController } from './printing-point.controller';
import { PrismaModule } from 'src/prisma/prisma.module';

@Module({
  controllers: [PrintingPointController],
  providers: [PrintingPointService],
  imports: [PrismaModule],
})
export class PrintingPointModule {}

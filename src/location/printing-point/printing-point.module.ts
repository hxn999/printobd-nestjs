import { Module } from '@nestjs/common';
import { PrintingPointService } from './printing-point.service';
import { PrintingPointController } from './printing-point.controller';

@Module({
  controllers: [PrintingPointController],
  providers: [PrintingPointService],
})
export class PrintingPointModule {}

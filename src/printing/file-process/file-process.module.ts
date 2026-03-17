import { Module } from '@nestjs/common';
import { FileProcessService } from './file-process.service';
import { FileProcessController } from './file-process.controller';
import { PrismaModule } from 'src/prisma/prisma.module';
import { R2Module } from 'src/r2/r2.module';
import { BullModule } from '@nestjs/bullmq';
import { join } from 'path';

@Module({
  controllers: [FileProcessController],
  providers: [FileProcessService],
  imports: [PrismaModule,R2Module, BullModule.registerQueue({
        name: 'file-process',
        processors: [join(__dirname, 'processor.js')],
      }),],
})
export class FileProcessModule {}

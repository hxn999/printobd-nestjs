import { Module } from '@nestjs/common';
import { FileProcessService } from './file-process.service';
import { FileProcessController } from './file-process.controller';
import { PrismaModule } from 'src/prisma/prisma.module';
import { R2Module } from 'src/r2/r2.module';
import { BullModule } from '@nestjs/bullmq';

@Module({
  controllers: [FileProcessController],
  providers: [FileProcessService],
  imports: [
    PrismaModule,
    R2Module,
    // Producer only — the dedicated `worker` container is the sole consumer
    // (see src/printing/file-process/processor.ts).
    BullModule.registerQueue({
      name: 'file-process',
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 1000,
        removeOnFail: 5000,
      },
    }),
  ],
})
export class FileProcessModule {}

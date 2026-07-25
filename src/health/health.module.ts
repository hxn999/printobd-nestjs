import { Module } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';
import { BullModule } from '@nestjs/bullmq';
import { HealthController } from './health.controller';
import { PrismaModule } from 'src/prisma/prisma.module';

@Module({
  imports: [
    TerminusModule,
    PrismaModule,
    // Reuses the existing BullMQ connection to PING Redis — no extra client.
    BullModule.registerQueue({ name: 'file-process' }),
  ],
  controllers: [HealthController],
})
export class HealthModule {}

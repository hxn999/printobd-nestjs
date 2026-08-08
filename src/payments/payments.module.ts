import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { PrismaModule } from '../prisma/prisma.module';
import { AuthModule } from '../auth/auth.module';
import { OrderSerialModule } from '../printing/print-order/order-serial.module';
import { AamarPayProvider } from './aamarpay.provider';
import { PaymentVerificationProcessor } from './payment-verification.processor';
import {
  PAYMENT_VERIFICATION_JOB_OPTIONS,
  PAYMENT_VERIFICATION_QUEUE,
} from './payment-verification.queue';

@Module({
  imports: [
    PrismaModule,
    AuthModule,
    OrderSerialModule,
    // Producer *and* consumer, unlike the file-process queue: the work is a
    // single gateway lookup and belongs next to the service that owns the
    // payment state machine (docs/hardening-plan.md #8).
    BullModule.registerQueue({
      name: PAYMENT_VERIFICATION_QUEUE,
      defaultJobOptions: PAYMENT_VERIFICATION_JOB_OPTIONS,
    }),
  ],
  controllers: [PaymentsController],
  providers: [PaymentsService, AamarPayProvider, PaymentVerificationProcessor],
  exports: [PaymentsService],
})
export class PaymentsModule {}

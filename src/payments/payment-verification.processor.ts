import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { PaymentsService } from './payments.service';
import {
  PAYMENT_VERIFICATION_QUEUE,
  PaymentVerificationJob,
} from './payment-verification.queue';

/**
 * Retries the server-to-server verification for transactions that a callback
 * could not settle (docs/hardening-plan.md #8).
 *
 * Runs in the API process rather than the `worker` container: the work is one
 * HTTP GET and one row update, and it needs the same PaymentsService that owns
 * the AWAITING_PAYMENT -> RECEIVED transition. Concurrency 1 — there is no
 * reason to hammer the gateway.
 */
@Processor(PAYMENT_VERIFICATION_QUEUE, { concurrency: 1 })
export class PaymentVerificationProcessor extends WorkerHost {
  private readonly logger = new Logger(PaymentVerificationProcessor.name);

  constructor(private readonly payments: PaymentsService) {
    super();
  }

  async process(job: Job<PaymentVerificationJob>) {
    const { tranId } = job.data;
    this.logger.log(`Reconciling payment ${tranId} (attempt ${job.attemptsMade + 1})`);

    // `reconcile` throws while the outcome is still unknown, which is what makes
    // BullMQ back off and try again. A job that exhausts its attempts stays in
    // the failed set on purpose: someone has to look at it.
    return this.payments.reconcile(tranId);
  }
}

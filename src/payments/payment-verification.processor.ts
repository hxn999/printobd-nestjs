import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, OnModuleInit } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { PaymentsService } from './payments.service';
import {
  PAYMENT_SWEEP_EVERY_MS,
  PAYMENT_SWEEP_JOB_ID,
  PAYMENT_SWEEP_JOB_OPTIONS,
  PAYMENT_VERIFICATION_QUEUE,
  PaymentVerificationJob,
  SWEEP_JOB,
} from './payment-verification.queue';

/**
 * Retries the server-to-server verification for transactions that a callback
 * could not settle (docs/hardening-plan.md #8), and runs the periodic sweep that
 * makes those retries reachable at all.
 *
 * Runs in the API process rather than the `worker` container: the work is one
 * HTTP GET and one row update, and it needs the same PaymentsService that owns
 * the AWAITING_PAYMENT -> RECEIVED transition. Concurrency 1 — there is no
 * reason to hammer the gateway.
 */
@Processor(PAYMENT_VERIFICATION_QUEUE, { concurrency: 1 })
export class PaymentVerificationProcessor
  extends WorkerHost
  implements OnModuleInit
{
  private readonly logger = new Logger(PaymentVerificationProcessor.name);

  constructor(
    private readonly payments: PaymentsService,
    @InjectQueue(PAYMENT_VERIFICATION_QUEUE)
    private readonly queue: Queue,
  ) {
    super();
  }

  /**
   * Install the repeatable sweep.
   *
   * `upsertJobScheduler`, not `add(..., { repeat })`. The scheduler is keyed by
   * the id we choose, so re-running this on every boot and on every API replica
   * converges on exactly one schedule — and changing `PAYMENT_SWEEP_EVERY_MS`
   * *replaces* the existing one instead of leaving the old interval firing
   * forever beside the new one with nothing in the code to say it exists.
   */
  async onModuleInit() {
    try {
      await this.queue.upsertJobScheduler(
        PAYMENT_SWEEP_JOB_ID,
        { every: PAYMENT_SWEEP_EVERY_MS },
        { name: SWEEP_JOB, data: {}, opts: PAYMENT_SWEEP_JOB_OPTIONS },
      );
      this.logger.log(
        `Payment sweep scheduled every ${PAYMENT_SWEEP_EVERY_MS / 60000} minutes`,
      );
    } catch (e: any) {
      // Redis unavailable at boot must not stop the API from serving. The sweep
      // is a safety net; the callback path still works without it, and the next
      // deploy re-registers this.
      this.logger.error(`Could not schedule the payment sweep: ${e.message}`);
    }
  }

  async process(job: Job<PaymentVerificationJob | Record<string, never>>) {
    if (job.name === SWEEP_JOB) {
      // Deliberately not allowed to throw past here: `attempts: 1` means a
      // thrown sweep is simply a dead job, and the next one is ten minutes
      // away. Logging it is the useful half.
      try {
        return await this.payments.sweepUnsettled();
      } catch (e: any) {
        this.logger.error(`Payment sweep failed: ${e.message}`);
        return { queued: 0, repaired: 0 };
      }
    }

    const { tranId } = job.data as PaymentVerificationJob;
    this.logger.log(
      `Reconciling payment ${tranId} (attempt ${job.attemptsMade + 1})`,
    );

    // `reconcile` throws while the outcome is still unknown, which is what makes
    // BullMQ back off and try again. A job that exhausts its attempts stays in
    // the failed set on purpose: someone has to look at it.
    return this.payments.reconcile(tranId);
  }
}

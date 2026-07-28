import type { JobsOptions } from 'bullmq';

/**
 * The out-of-band half of docs/hardening-plan.md #8.
 *
 * Failing closed on an unavailable verification is only safe if "we do not
 * know yet" eventually becomes "we know": otherwise a momentary gateway blip
 * strands a customer who really did pay, with a paid order that never reaches
 * the printer. This queue is what turns the hold into a retry.
 */
export const PAYMENT_VERIFICATION_QUEUE = 'payment-verification';

export type PaymentVerificationJob = { tranId: string };

/**
 * Roughly 1m, 2m, 4m … 32m — about an hour of cover, which spans the kind of
 * gateway outage that resolves itself. Failed jobs are *kept*: a transaction
 * that exhausts its attempts is a real customer whose money may have moved, and
 * the dead job is the record that says so.
 */
export const PAYMENT_VERIFICATION_JOB_OPTIONS: JobsOptions = {
  attempts: 7,
  backoff: { type: 'exponential', delay: 60_000 },
  removeOnComplete: 1000,
  removeOnFail: false,
};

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

/** Job names carried on this queue. */
export const VERIFY_JOB = 'verify';
export const SWEEP_JOB = 'sweep';

export type PaymentVerificationJob = { tranId: string };

/**
 * The periodic sweep that makes the retry above unconditional.
 *
 * `scheduleReconciliation` only ever runs when a callback arrived, so until this
 * existed the whole retry apparatus was reachable only by transactions the
 * gateway had already told us about. A customer who closed the checkout tab
 * produced no callback at all: nothing asked aamarPay about them, so the
 * `ABANDONED_AFTER_MS` rule never got a chance to fire and the transaction held
 * PENDING — with its order stuck AWAITING_PAYMENT and its files locked to it —
 * forever. Worse, a customer who *did* pay but lost both the browser redirect
 * and the IPN was stranded the same way, money gone.
 *
 * Every 10 minutes is far more often than it needs to be to clear a 45-minute
 * deadline, and the sweep is one indexed query when there is nothing to do.
 */
export const PAYMENT_SWEEP_JOB_ID = 'payment-sweep';
export const PAYMENT_SWEEP_EVERY_MS = 10 * 60 * 1000;

/**
 * How stale a non-final transaction must be before the sweep asks about it.
 *
 * Short, because this is not the abandonment deadline — it is only "the
 * callback that would normally settle this has had time to arrive". The real
 * decision is still `settleFromGateway`'s, and it will hold anything the
 * gateway has not finished with.
 */
export const SWEEP_STALE_AFTER_MS = 5 * 60 * 1000;

/**
 * Sweeping runs on the same queue but must NOT inherit
 * `PAYMENT_VERIFICATION_JOB_OPTIONS`: a repeatable job that is kept on failure
 * accumulates one dead job per run forever, and retrying a sweep is pointless
 * when another one is due in ten minutes anyway.
 */
export const PAYMENT_SWEEP_JOB_OPTIONS: JobsOptions = {
  attempts: 1,
  removeOnComplete: 24,
  removeOnFail: 24,
};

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

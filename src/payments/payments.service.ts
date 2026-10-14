import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { AamarPayProvider } from './aamarpay.provider';
import * as crypto from 'crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { OwnerContext } from 'src/common/owner-context';
import {
  PAYMENT_VERIFICATION_QUEUE,
  SWEEP_STALE_AFTER_MS,
  VERIFY_JOB,
} from './payment-verification.queue';
import { OrderSerialService } from 'src/printing/print-order/order-serial.service';
import { withApiPrefix } from 'src/common/api-prefix';
import { CacheService } from 'src/lib/cache/cache.service';

/**
 * The only currency the gateway account is configured for. Deliberately not a
 * parameter: the charged amount is computed in Tk from the order, so letting a
 * caller name the currency would re-open the "client dictates what it pays"
 * hole in a different unit (docs/hardening-plan.md #6).
 */
const CURRENCY = 'BDT';

/**
 * Deliberate: the gateway rounds, so a sub-Tk difference is not evidence of
 * tampering. Anything larger is.
 */
const AMOUNT_TOLERANCE_TK = 1.0;

/**
 * How long a gateway session is given before a transaction the gateway has
 * never received money for is treated as abandoned.
 *
 * This exists because of what aamarPay actually reports. A transaction that was
 * created and then cancelled, or simply walked away from, keeps
 * `pay_status: "Not-Available"` / `status_code: "0"` / `status_title: "Payment
 * Not Yet Received"` forever — the record never acquires a "cancelled" spelling,
 * because from the gateway's point of view nothing was ever processed. Without
 * a deadline those transactions hold indefinitely: they burn the whole retry
 * budget and dead-letter, so every abandoned checkout became a job for a human.
 *
 * 45 minutes is comfortably longer than any real payment takes (aamarPay's own
 * page expires well before that) and still inside the ~63 minutes of retry
 * cover, so the last attempt or two settles it rather than failing.
 *
 * This is fail-closed either way: it only ever settles a transaction the
 * gateway itself says it has received no money for, and marking one CANCELLED
 * is not final — only SUCCESS short-circuits a later verification, so a
 * genuinely-paid transaction that settles late is still corrected upward.
 */
export const ABANDONED_AFTER_MS = 45 * 60 * 1000;

/**
 * How many transactions one sweep will pick up per category. The verification
 * worker runs at concurrency 1, so a bigger batch would only queue depth, not
 * throughput; a backlog drains across successive runs instead.
 */
const SWEEP_BATCH_SIZE = 200;

function isSuccessfulTransaction(source: any): boolean {
  const payStatus = String(source?.pay_status || '').toLowerCase();
  const statusCode = String(source?.status_code || '');
  return payStatus === 'successful' || statusCode === '2';
}

/**
 * What the gateway's own record says.
 *
 * `PENDING`, `NOT_ATTEMPTED` and `UNKNOWN` are all distinct from `FAILED` on
 * purpose: none of them is a decision, and treating any as failure would settle
 * a payment that is still in flight.
 *
 * `NOT_ATTEMPTED` is separated from `PENDING` because only it is eligible for
 * the abandonment deadline above — "the gateway has received nothing" is a
 * claim we can act on after long enough, whereas "the gateway is still
 * processing" and "we do not recognise this status" are not.
 */
type SettledOutcome = 'SUCCESS' | 'FAILED' | 'CANCELLED';
type GatewayOutcome =
  | SettledOutcome
  | 'PENDING'
  | 'NOT_ATTEMPTED'
  | 'UNKNOWN';

function classifyGatewayStatus(source: any): GatewayOutcome {
  if (isSuccessfulTransaction(source)) return 'SUCCESS';

  const payStatus = String(source?.pay_status || '').toLowerCase();

  switch (payStatus) {
    case 'failed':
    case 'failure':
      return 'FAILED';
    case 'cancelled':
    case 'canceled':
    case 'cancel':
      return 'CANCELLED';
    case 'pending':
    case 'processing':
    case 'incomplete':
      return 'PENDING';
    // What aamarPay actually returns for a transaction it has a record of but
    // has received no payment for — the state a cancelled or abandoned checkout
    // stays in permanently. Verified against the live sandbox: a session that
    // has only been initiated reads
    // `{"pay_status":"Not-Available","status_code":"0",
    //   "status_title":"Payment Not Yet Received"}`.
    case 'not-available':
    case 'not available':
    // A checkout whose gateway session timed out with nothing paid. Seen live
    // on 2026-10-14 for every abandoned transaction in the backlog; as UNKNOWN
    // it held forever and burned the retry budget on each sweep.
    case 'expired':
      return 'NOT_ATTEMPTED';
  }

  // Same state, reached through the numeric field, for stores whose responses
  // spell `pay_status` differently. `status_code` 2 is success and was handled
  // above; 0 is "nothing received".
  if (String(source?.status_code ?? '') === '0') {
    return 'NOT_ATTEMPTED';
  }

  return 'UNKNOWN';
}

/**
 * The result of asking the gateway directly. `UNAVAILABLE` is not "not paid" —
 * it is "we do not know", and the difference is the whole of #8: the old code
 * collapsed the two by falling back to the request body.
 */
type GatewayVerification =
  | { outcome: 'VERIFIED'; data: any }
  | { outcome: 'UNAVAILABLE'; reason: string };

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  /**
   * How many orders this process has had to repair after a settlement that did
   * not finish (#3). Process-local and reset by a restart — it is a smoke
   * alarm, not an accounting record.
   */
  private repairedTotal = 0;

  constructor(
    private prisma: PrismaService,
    private configService: ConfigService,
    private aamarpay: AamarPayProvider,
    @InjectQueue(PAYMENT_VERIFICATION_QUEUE)
    private verificationQueue: Queue,
    private orderSerial: OrderSerialService,
    private cache: CacheService,
  ) {}

  /**
   * The single source of truth for what an order costs: the persisted line-item
   * costs plus the order's own platform fee. Never a number that arrived over
   * the wire.
   *
   * Also refuses orders that are not awaiting payment, so a settled order
   * cannot have a second session minted against it, and refuses an order the
   * caller does not own.
   */
  private async resolveOrderAmount(
    printOrderId: number,
    owner: OwnerContext,
  ): Promise<number> {
    const order = await this.prisma.printOrder.findUnique({
      where: { id: printOrderId },
      select: {
        id: true,
        status: true,
        platformFee: true,
        userId: true,
        anonId: true,
        prints: { select: { cost: true } },
      },
    });

    if (!order) {
      throw new NotFoundException('Print order not found');
    }

    // `POST /payments/init` is public, and until now it would open a session
    // against *any* order id — a stranger could enumerate order totals, and
    // customer-facing gateway pages, for orders that were not theirs (#7).
    // 404, not 403: a distinct refusal would confirm the order exists.
    const isOwner = owner.userId
      ? order.userId === owner.userId
      : !!owner.anonId && order.userId === null && order.anonId === owner.anonId;

    if (!isOwner) {
      throw new NotFoundException('Print order not found');
    }

    if (order.status !== 'AWAITING_PAYMENT') {
      throw new BadRequestException('Print order is not awaiting payment');
    }

    if (order.prints.length === 0) {
      throw new BadRequestException('Print order has no prints to charge for');
    }

    const amount =
      order.prints.reduce((sum, print) => sum + print.cost, 0) +
      order.platformFee;

    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException('Print order has no chargeable amount');
    }

    return amount;
  }

  async createPaymentSession(params: {
    /**
     * Who is paying, from `@Owner()` — a verified JWT or the httpOnly guest
     * cookie. Required, and the only thing that decides which order a session
     * may be opened against. There is deliberately no `userId` parameter: a
     * caller-named user id is what let a session be attributed to someone else
     * (#7), and it was silently `undefined` in the controller anyway, because
     * the JWT payload has no `sub`.
     */
    owner: OwnerContext;
    printOrderId: number;
    /**
     * Cross-check only, never the charged amount. Internal callers that already
     * priced the order pass what they computed; a disagreement with the
     * persisted order means the two pricing paths have drifted, and the safe
     * response is to refuse rather than to pick one.
     */
    expectedAmount?: number;
    kind?: 'ONE_TIME' | 'SUBSCRIPTION';
    gateway?: string;
    meta?: any;
    customerInfo?: {
      name?: string;
      email?: string;
      phone?: string;
      address?: string;
    };
  }): Promise<any> {
    const kind = params.kind || 'ONE_TIME';

    // Subscriptions have no server-side price source, so there is nothing to
    // recompute from — which is exactly the shape of the bug being fixed here.
    // Refuse rather than fall back to a caller-supplied number.
    if (kind !== 'ONE_TIME') {
      throw new BadRequestException(`Payment kind ${kind} is not supported`);
    }

    // Every session is bound to an order the caller owns, and the amount comes
    // from that order.
    const finalAmount = await this.resolveOrderAmount(
      params.printOrderId,
      params.owner,
    );

    if (
      params.expectedAmount !== undefined &&
      Math.round(params.expectedAmount) !== finalAmount
    ) {
      this.logger.error(
        `Amount drift on order #${params.printOrderId}: caller computed ` +
          `${params.expectedAmount}, order totals ${finalAmount}`,
      );
      throw new BadRequestException('Payment amount does not match the order');
    }

    const currency = CURRENCY;
    const gateway = params.gateway || 'AAMARPAY';

    /**
     * Find the order's live checkout, or start one — never both.
     *
     * Nothing used to stop `POST /payments/init` minting an unlimited number of
     * simultaneously-payable aamarPay pages for one order: the only gate was
     * `resolveOrderAmount`'s AWAITING_PAYMENT check, and an order stays in that
     * state for as long as it goes unpaid. Two tabs, or an impatient retry while
     * the first callback was still in flight, therefore produced two live
     * sessions — and paying both charged the customer twice, because the second
     * settlement verifies SUCCESS perfectly happily and `promoteOrder` is
     * idempotent, so the extra money bought nothing and there is no refund path
     * in this codebase to give it back with (`PaymentStatus.REFUNDED` has no
     * writer).
     *
     * The reuse window is `ABANDONED_AFTER_MS`, the same deadline
     * `settleFromGateway` uses to call a checkout dead. Inside it, the existing
     * page is still payable and is the one to hand back. Outside it, the session
     * is abandoned by our own definition, so a fresh one is correct — the stale
     * row is left alone for the gateway to decide on, exactly as before.
     *
     * The row lock is what makes this hold under concurrency: two inits arriving
     * together would otherwise both see no live session and both create one,
     * which is the very race being closed. Locking the *order* rather than the
     * transaction table gives us a row that is guaranteed to exist and is
     * already the thing being serialised on.
     */
    const reusableAfter = new Date(Date.now() - ABANDONED_AFTER_MS);

    const session = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "PrintOrder" WHERE id = ${params.printOrderId} FOR UPDATE`;

      const live = await tx.paymentTransaction.findFirst({
        where: {
          printOrderId: params.printOrderId,
          gateway,
          status: 'PENDING',
          // An INITIATED row is deliberately not reusable: it never got a
          // `payment_url`, so there is nothing to send the customer to.
          gatewayPageUrl: { not: null },
          createdAt: { gte: reusableAfter },
        },
        orderBy: { createdAt: 'desc' },
      });

      if (live) {
        return { reused: true as const, payment: live };
      }

      return {
        reused: false as const,
        payment: await tx.paymentTransaction.create({
          data: {
            userId: params.owner.userId ?? null,
            printOrderId: params.printOrderId,
            kind,
            gateway,
            amount: finalAmount,
            currency,
            tranId: crypto.randomUUID().replace(/-/g, '').toUpperCase(),
            status: 'INITIATED',
            meta: params.meta || {},
          },
        }),
      };
    });

    const payment = session.payment;

    if (session.reused) {
      this.logger.log(
        `Reusing live payment session ${payment.tranId} for order ` +
          `#${params.printOrderId} rather than opening a second one`,
      );
      return {
        payment_id: payment.id,
        tran_id: payment.tranId,
        gateway_page_url: payment.gatewayPageUrl,
      };
    }

    const backendUrl =
      this.configService.get<string>('BACKEND_URL') || 'http://localhost:3005';

    const postBody = {
      tran_id: payment.tranId,
      amount: Number(payment.amount),
      currency: payment.currency,
      desc: `PrintOrder ${params.printOrderId}`,
      cus_name: params.customerInfo?.name || 'Guest Customer',
      cus_email: params.customerInfo?.email || 'guest@example.com',
      cus_phone: params.customerInfo?.phone || '01700000000',
      cus_add1: params.customerInfo?.address || 'N/A',
      cus_city: 'Dhaka',
      cus_country: 'Bangladesh',
      success_url: `${backendUrl}${withApiPrefix('/payments/success')}`,
      fail_url: `${backendUrl}${withApiPrefix('/payments/fail')}`,
      cancel_url: `${backendUrl}${withApiPrefix('/payments/cancel')}`,
    };

    if (gateway === 'AAMARPAY') {
      try {
        const initResp = await this.aamarpay.createSession(postBody);

        await this.prisma.paymentTransaction.update({
          where: { id: payment.id },
          data: {
            initResponse: initResp,
            gatewayPageUrl: initResp.payment_url,
            status: 'PENDING',
          },
        });

        return {
          payment_id: payment.id,
          tran_id: payment.tranId,
          gateway_page_url: initResp.payment_url,
        };
      } catch (error) {
        await this.prisma.paymentTransaction.update({
          where: { id: payment.id },
          data: {
            status: 'FAILED',
            initResponse: { error: error.message },
          },
        });
        throw error;
      }
    } else {
      throw new Error(`Gateway ${gateway} is not supported yet`);
    }
  }

  /**
   * Ask aamarPay what it thinks happened, and answer only in terms of what it
   * actually told us.
   *
   * Every failure — transport error, timeout, HTTP error, non-JSON body, a body
   * that describes no transaction, a body with a status we do not recognise —
   * is `UNAVAILABLE`. It is never "not paid", and it is never an excuse to read
   * the caller's POST body instead.
   */
  private async verifyWithGateway(tranId: string): Promise<GatewayVerification> {
    let raw: any;
    try {
      raw = await this.aamarpay.searchTransaction(tranId);
    } catch (e: any) {
      return { outcome: 'UNAVAILABLE', reason: `search failed: ${e.message}` };
    }

    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { outcome: 'UNAVAILABLE', reason: 'search returned no object' };
    }

    // The gateway answers a lookup for a transaction it has never seen with a
    // body that carries no transaction id. That is not evidence of failure —
    // it is the absence of evidence, and it must not settle anything.
    //
    // Note this is deliberately NOT eligible for the abandonment deadline in
    // `settleFromGateway`: "aamarPay has no record of this id" also describes a
    // wrong `AAMARPAY_STORE_ID`/`AAMARPAY_SIGNATURE_KEY`, and expiring
    // transactions wholesale because of a config mistake is exactly the failure
    // mode the fail-closed design exists to prevent. Only a record the gateway
    // *does* hold, saying it received nothing, can be aged out.
    if (typeof raw.mer_txnid !== 'string' || raw.mer_txnid === '') {
      // `status: "Invalid-Data"` is the sandbox's (and live's) answer for an
      // unknown request_id or a bad signature key. Naming it makes the
      // difference greppable in a log full of generic hold lines.
      const status = String(raw.status ?? '');
      return {
        outcome: 'UNAVAILABLE',
        reason: status
          ? `gateway holds no record for this transaction (status: ${status})`
          : 'search returned no mer_txnid',
      };
    }

    return { outcome: 'VERIFIED', data: raw };
  }

  /**
   * Settle a transaction against the gateway's own record.
   *
   * `payload` — the unauthenticated callback body — is stored as evidence and
   * read for *nothing*. Anyone can POST to `/payments/success` or `/payments/ipn`
   * with a guessed `tran_id`; the old code caught a search failure, logged it,
   * and then did `source = verified || payload`, so a single timeout turned that
   * POST into proof of payment (docs/hardening-plan.md #8).
   *
   * `settled: false` means "we still do not know" — the transaction is left in
   * whatever non-final state it was in, and the caller arranges another look.
   */
  private async settleFromGateway(payment: any, payload: any | null) {
    if (payment.gateway !== 'AAMARPAY') {
      return {
        success: false,
        settled: true,
        message: 'Unsupported gateway validation',
      };
    }

    // Replay: a second callback for a settled transaction changes nothing about
    // the payment. It is, however, the only chance to finish the bookkeeping
    // that follows a success — promoting the order and minting its serial are
    // both non-fatal on the first pass, so a transaction can legitimately be
    // SUCCESS while its order is still AWAITING_PAYMENT or unnumbered. Before
    // this, the short-circuit above meant that state could never be repaired by
    // a retry: the customer had paid, and their order needed a human.
    if (payment.status === 'SUCCESS') {
      await this.promoteOrder(payment.printOrderId);
      return { success: true, settled: true, message: 'Already processed' };
    }

    const verification = await this.verifyWithGateway(payment.tranId);

    if (verification.outcome === 'UNAVAILABLE') {
      return this.holdUnverified(payment, payload, verification.reason);
    }

    const source = verification.data;

    // From here on, `source` is the only input. Note there is no
    // `|| payload.tran_id` fallback: a verified record that names a different
    // transaction is a mismatch, not something to paper over.
    if (source.mer_txnid !== payment.tranId) {
      return this.markInvalid(
        payment,
        payload,
        source,
        'Transaction ID mismatch',
      );
    }

    const verifiedAmount = Number(source.amount);
    const expectedAmount = Number(payment.amount);

    // `Number(undefined) === NaN`, and the old `source.amount || 0` turned a
    // missing amount into 0 — which then failed the tolerance check and marked a
    // real transaction INVALID. An absent amount is a gap in the evidence.
    if (!Number.isFinite(verifiedAmount)) {
      return this.holdUnverified(
        payment,
        payload,
        'search returned no usable amount',
      );
    }

    if (Math.abs(verifiedAmount - expectedAmount) > AMOUNT_TOLERANCE_TK) {
      return this.markInvalid(
        payment,
        payload,
        source,
        `Amount mismatch: expected ${expectedAmount}, got ${verifiedAmount}`,
      );
    }

    const classified = classifyGatewayStatus(source);

    // Still in flight, or a status this code has never seen. Neither is a
    // decision; the old code's `let finalStatus = 'FAILED'` default meant an
    // unrecognised status silently killed a payment that was still running.
    if (classified === 'PENDING' || classified === 'UNKNOWN') {
      return this.holdUnverified(
        payment,
        payload,
        `gateway status not final: ${String(source.pay_status ?? 'absent')}`,
        source,
      );
    }

    // The gateway has the transaction and says it has received nothing for it.
    // Below the deadline that is an unfinished checkout; above it, the session
    // is dead and the customer either cancelled or walked away. Settling it as
    // CANCELLED is what stops abandoned and cancelled checkouts from holding
    // forever — see ABANDONED_AFTER_MS.
    let outcome: SettledOutcome;

    if (classified === 'NOT_ATTEMPTED') {
      if (!this.isPastAbandonDeadline(payment)) {
        return this.holdUnverified(
          payment,
          payload,
          `gateway has received no payment yet: ${String(source.pay_status ?? 'absent')}`,
          source,
        );
      }

      this.logger.log(
        `Payment ${payment.tranId} abandoned: gateway received nothing within ` +
          `${ABANDONED_AFTER_MS / 60000} minutes`,
      );
      outcome = 'CANCELLED';
    } else {
      outcome = classified;
    }

    const updated = await this.prisma.paymentTransaction.update({
      where: { id: payment.id },
      data: {
        status: outcome,
        paidAt: outcome === 'SUCCESS' ? new Date() : null,
        // Authoritative columns are written from the verified record only. The
        // callback body reaches `callbackPayload` and stops there.
        valId: source.pg_txnid || payment.valId,
        bankTranId: source.bank_trxid || payment.bankTranId,
        cardType: source.card_type || payment.cardType,
        storeAmount: source.amount_bdt
          ? String(source.amount_bdt)
          : payment.storeAmount,
        riskLevel: source.risk_level || payment.riskLevel,
        riskTitle: source.risk_title || payment.riskTitle,
        ...(payload ? { callbackPayload: payload } : {}),
        validationResponse: source,
      },
    });

    if (outcome === 'SUCCESS') {
      await this.promoteOrder(updated.printOrderId);
    }

    return { success: outcome === 'SUCCESS', settled: true, message: outcome };
  }

  /**
   * Everything that follows a confirmed payment: the order becomes fulfillable
   * and gets its counter-desk number.
   *
   * This is the *only* writer of AWAITING_PAYMENT -> RECEIVED, and it runs only
   * after the server-to-server verification in `settleFromGateway`
   * (docs/hardening-plan.md #5). Do not scatter this transition into other
   * services.
   *
   * Idempotent, because it is also called on the replay path: the status write
   * is conditional on the order still awaiting payment, so it cannot walk a
   * PRINTED or SENT order backwards, and `assignSerial` keeps any serial the
   * order already has.
   *
   * Nothing in here is fatal. The money has already moved; reporting a payment
   * as failed because a counter row misbehaved would be far worse than an order
   * that needs a serial backfilled by hand.
   */
  private async promoteOrder(printOrderId: number | null | undefined) {
    if (!printOrderId) return;

    try {
      // `updateMany` with an explicit status guard, not `update`. A replayed
      // callback for an order the shop has already moved to PRINTED must not
      // reset it to RECEIVED and put a finished job back in the queue —
      // `PrintOrderService.updateStatuses` refuses backwards moves for exactly
      // that reason, and this path must not be the way around it.
      const { count } = await this.prisma.printOrder.updateMany({
        where: { id: printOrderId, status: 'AWAITING_PAYMENT' },
        data: { status: 'RECEIVED' },
      });

      // This method is the single funnel for an order *entering* the shop
      // queue, so it is the only place on the payment side that needs to
      // retire the cached queue — settleFromGateway, validateAndFinalize,
      // reconcile and the sweep all reach the queue through here.
      //
      // Guarded on `count` for the same reason the status guard above exists:
      // a replayed callback for an order the shop already finished changed
      // nothing, and must not churn that shop's cache either.
      //
      // The extra read is deliberate. `updateMany` returns no rows, so the
      // printer has to be looked up — but promotion happens once in an order's
      // life, and it buys back a cached read on a loop that polls every ten
      // seconds. One query for hundreds is a trade worth making.
      if (count > 0) {
        const order = await this.prisma.printOrder.findUnique({
          where: { id: printOrderId },
          select: { printerId: true },
        });
        if (order?.printerId) {
          await this.cache.invalidate('queue', order.printerId);
        }
      }
    } catch (err) {
      this.logger.error(
        `Failed to promote order ${printOrderId} to RECEIVED: ${String(err)}`,
      );
    }

    // Minted once the money is confirmed, so abandoned checkouts never consume
    // a number.
    try {
      await this.orderSerial.assignSerial(printOrderId);
    } catch (err) {
      this.logger.error(
        `Failed to assign serial to order ${printOrderId}: ${String(err)}`,
      );
    }
  }

  /**
   * True once a transaction is old enough that "the gateway has received
   * nothing" can only mean the customer is never coming back.
   *
   * A row with no usable `createdAt` is treated as *not* past the deadline. An
   * unreadable timestamp must never be the thing that settles a payment, and
   * holding costs nothing but another retry.
   */
  private isPastAbandonDeadline(payment: any): boolean {
    const createdAt = payment?.createdAt ? new Date(payment.createdAt) : null;

    if (!createdAt || Number.isNaN(createdAt.getTime())) {
      return false;
    }

    return Date.now() - createdAt.getTime() > ABANDONED_AFTER_MS;
  }

  /**
   * We could not establish what happened. Record why, change nothing that
   * matters, and leave the transaction where it was.
   */
  private async holdUnverified(
    payment: any,
    payload: any | null,
    reason: string,
    source?: any,
  ) {
    this.logger.error(
      `Payment ${payment.tranId} left ${payment.status}: ${reason}`,
    );

    const meta =
      payment.meta && typeof payment.meta === 'object' && !Array.isArray(payment.meta)
        ? payment.meta
        : {};

    await this.prisma.paymentTransaction.update({
      where: { id: payment.id },
      // `status` is deliberately absent from this update.
      data: {
        ...(payload ? { callbackPayload: payload } : {}),
        ...(source ? { validationResponse: source } : {}),
        meta: {
          ...meta,
          verification: {
            state: 'UNAVAILABLE',
            reason,
            attempts: Number((meta as any)?.verification?.attempts ?? 0) + 1,
            lastAttemptAt: new Date().toISOString(),
          },
        },
      },
    });

    return {
      success: false,
      settled: false,
      message: 'Payment verification unavailable',
    };
  }

  private async markInvalid(
    payment: any,
    payload: any | null,
    source: any,
    message: string,
  ) {
    this.logger.error(`Payment ${payment.tranId} marked INVALID: ${message}`);

    await this.prisma.paymentTransaction.update({
      where: { id: payment.id },
      data: {
        status: 'INVALID',
        ...(payload ? { callbackPayload: payload } : {}),
        validationResponse: source,
      },
    });

    return { success: false, settled: true, message };
  }

  /**
   * Entry point for the gateway's success callback and its IPN. The body is a
   * *notification* — it says which transaction to go and check, and nothing
   * more. It cannot decide the outcome, so a forged one achieves nothing beyond
   * making us ask aamarPay a question we would have asked anyway.
   */
  async validateAndFinalize(tranId: string, payload: any) {
    const payment = await this.prisma.paymentTransaction.findUnique({
      where: { tranId },
    });

    if (!payment) {
      return { success: false, message: 'Payment not found' };
    }

    const result = await this.settleFromGateway(payment, payload);

    // Fail-closed leaves genuinely-paid transactions sitting in PENDING when the
    // gateway is unreachable, so the retry is part of the fix rather than an
    // extra: without it, a 30-second outage would strand a customer's paid order
    // permanently.
    if (!result.settled) {
      await this.scheduleReconciliation(payment.tranId);
    }

    return { success: result.success, message: result.message };
  }

  /**
   * Out-of-band retry, driven by the `payment-verification` queue. Takes no
   * callback body at all — by this point there is nothing to trust but the
   * gateway. Throws when the outcome is still unknown so BullMQ backs off and
   * tries again.
   */
  async reconcile(tranId: string) {
    const payment = await this.prisma.paymentTransaction.findUnique({
      where: { tranId },
    });

    if (!payment) {
      // Nothing to retry — do not throw, or the job would loop forever.
      return { success: false, message: 'Payment not found' };
    }

    const result = await this.settleFromGateway(payment, null);

    if (!result.settled) {
      throw new Error(
        `Payment ${tranId} still unverified: ${result.message}`,
      );
    }

    return { success: result.success, message: result.message };
  }

  private async scheduleReconciliation(tranId: string) {
    // A hyphen, never a colon. BullMQ builds its Redis keys with `:` and
    // rejects any custom id containing one ("Custom Id cannot contain :"). The
    // id used to be `verify:<tranId>`, so every `add` below threw, the catch
    // logged it, and nothing was ever queued: a payment whose callback never
    // arrived stayed PENDING for good, and the sweep's "queued N
    // verification(s)" counted attempts that had all failed (2026-10-12).
    const jobId = `verify-${tranId}`;

    try {
      // BullMQ silently ignores an `add` whose jobId already exists — including
      // one that has already finished. With `removeOnFail: false` a job that
      // exhausted its attempts is kept forever, so the *first* hold for a
      // transaction permanently poisoned its own jobId: no later callback, and
      // no manual replay, could ever queue reconciliation for it again. The job
      // that was retained as the record of the problem was also what prevented
      // the problem from being retried.
      //
      // Clearing a finished job before re-adding keeps the dedupe that matters
      // (a success callback and an IPN arriving together queue one job) without
      // the permanence.
      const existing = await this.verificationQueue.getJob(jobId);

      if (existing) {
        const finished =
          (await existing.isCompleted()) || (await existing.isFailed());

        if (!finished) {
          // Still queued, delayed or running — that job will do this work.
          return;
        }

        await existing.remove();
      }

      await this.verificationQueue.add(VERIFY_JOB, { tranId }, { jobId });
    } catch (e: any) {
      // Redis being down must not turn into a 500 on the gateway's callback —
      // aamarPay would retry the IPN, and the transaction is already recorded as
      // needing attention.
      this.logger.error(
        `Could not queue reconciliation for ${tranId}: ${e.message}`,
      );
    }
  }

  /**
   * The periodic sweep. Two jobs, both of which exist because the callback path
   * is not guaranteed to run.
   *
   * 1. **Unsettled transactions.** `scheduleReconciliation` is only reached from
   *    `validateAndFinalize`, i.e. only when aamarPay actually called us. A
   *    customer who closes the checkout tab generates no callback at all, so
   *    nothing ever asked the gateway about them and `ABANDONED_AFTER_MS` never
   *    got the chance to settle them as CANCELLED. Same shape, far worse
   *    consequence, for a customer who paid and then lost both the redirect and
   *    the IPN: PENDING forever, order unfulfillable, money moved.
   *
   * 2. **Successes whose bookkeeping did not finish.** The SUCCESS write and
   *    `promoteOrder` are two statements, not one transaction, and everything
   *    inside `promoteOrder` is deliberately non-fatal. A crash, a deploy or a
   *    DB blip between them leaves a paid transaction attached to an
   *    AWAITING_PAYMENT order, or to one with no serial. That used to need a
   *    human and a hand-written UPDATE; `promoteOrder` is idempotent, so
   *    re-running it here repairs both.
   *
   * Deliberately returns counts rather than throwing: a sweep that fails is not
   * worth retrying when the next one is ten minutes away, and BullMQ is
   * configured accordingly (PAYMENT_SWEEP_JOB_OPTIONS).
   */
  async sweepUnsettled() {
    const staleBefore = new Date(Date.now() - SWEEP_STALE_AFTER_MS);

    // Bounded, oldest first. A backlog drains over several runs rather than
    // opening thousands of gateway lookups in one tick — `reconcile` runs at
    // concurrency 1 regardless, so a larger batch would only inflate the queue.
    const unsettled = await this.prisma.paymentTransaction.findMany({
      where: {
        status: { in: ['INITIATED', 'PENDING'] },
        createdAt: { lt: staleBefore },
      },
      select: { tranId: true },
      orderBy: { createdAt: 'asc' },
      take: SWEEP_BATCH_SIZE,
    });

    for (const { tranId } of unsettled) {
      // Dedupes against a retry that is already queued or running for this
      // transaction — see scheduleReconciliation.
      await this.scheduleReconciliation(tranId);
    }

    // A SUCCESS payment is proof the order should be fulfillable; the order
    // itself is the evidence that the follow-up did not complete.
    const unfinished = await this.prisma.paymentTransaction.findMany({
      where: {
        status: 'SUCCESS',
        printOrderId: { not: null },
        printOrder: {
          OR: [{ status: 'AWAITING_PAYMENT' }, { serialNo: null }],
        },
      },
      select: { tranId: true, printOrderId: true },
      orderBy: { createdAt: 'asc' },
      take: SWEEP_BATCH_SIZE,
    });

    for (const payment of unfinished) {
      this.logger.warn(
        `Repairing order ${payment.printOrderId}: payment ${payment.tranId} ` +
          `is SUCCESS but the order was never fully promoted`,
      );
      await this.promoteOrder(payment.printOrderId);
    }

    if (unfinished.length) {
      // Deliberately a running total, not a per-run count (#10). One repair is
      // an unlucky restart; a number that keeps climbing means settlement is
      // routinely failing half-way, and only the cumulative figure shows the
      // difference. Structured so it can be scraped without parsing prose.
      this.repairedTotal += unfinished.length;
      this.logger.warn(
        `payment.settlement.repaired count=${unfinished.length} ` +
          `total=${this.repairedTotal}`,
      );
    }

    if (unsettled.length || unfinished.length) {
      this.logger.log(
        `Payment sweep: queued ${unsettled.length} verification(s), ` +
          `repaired ${unfinished.length} order(s)`,
      );
    }

    return { queued: unsettled.length, repaired: unfinished.length };
  }

  /*
   * `updatePaymentFromPayload`, `handleFailed` and `handleCancelled` used to
   * live here and are deliberately gone (docs/hardening-plan.md #9).
   *
   * They wrote `status`, `valId`, `bankTranId`, `riskLevel` and friends straight
   * from an unauthenticated POST body, so `POST /payments/fail` with a known
   * `tran_id` flipped a real, paid transaction to FAILED and poisoned its audit
   * columns with attacker-chosen values.
   *
   * There is no "apply this status" method any more, on purpose: every callback
   * route — success, fail, cancel and IPN alike — goes through
   * `validateAndFinalize`, and only the gateway's own record decides. A route
   * name is not evidence.
   */
}

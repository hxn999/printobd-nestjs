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
import { PAYMENT_VERIFICATION_QUEUE } from './payment-verification.queue';
import { OrderSerialService } from 'src/printing/print-order/order-serial.service';
import { withApiPrefix } from 'src/common/api-prefix';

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

function isSuccessfulTransaction(source: any): boolean {
  const payStatus = String(source?.pay_status || '').toLowerCase();
  const statusCode = String(source?.status_code || '');
  return payStatus === 'successful' || statusCode === '2';
}

/**
 * What the gateway's own record says. `PENDING` and `UNKNOWN` are distinct from
 * `FAILED` on purpose: neither is a decision, and treating either as failure
 * would settle a payment that is still in flight.
 */
type SettledOutcome = 'SUCCESS' | 'FAILED' | 'CANCELLED';
type GatewayOutcome = SettledOutcome | 'PENDING' | 'UNKNOWN';

function classifyGatewayStatus(source: any): GatewayOutcome {
  if (isSuccessfulTransaction(source)) return 'SUCCESS';

  switch (String(source?.pay_status || '').toLowerCase()) {
    case 'failed':
      return 'FAILED';
    case 'cancelled':
    case 'canceled':
      return 'CANCELLED';
    case 'pending':
    case 'processing':
      return 'PENDING';
    default:
      return 'UNKNOWN';
  }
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

  constructor(
    private prisma: PrismaService,
    private configService: ConfigService,
    private aamarpay: AamarPayProvider,
    @InjectQueue(PAYMENT_VERIFICATION_QUEUE)
    private verificationQueue: Queue,
    private orderSerial: OrderSerialService,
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

    const tranId = crypto.randomUUID().replace(/-/g, '').toUpperCase();
    const currency = CURRENCY;
    const gateway = params.gateway || 'AAMARPAY';

    const payment = await this.prisma.paymentTransaction.create({
      data: {
        userId: params.owner.userId ?? null,
        printOrderId: params.printOrderId,
        kind,
        gateway,
        amount: finalAmount,
        currency,
        tranId,
        status: 'INITIATED',
        meta: params.meta || {},
      },
    });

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
    if (typeof raw.mer_txnid !== 'string' || raw.mer_txnid === '') {
      return {
        outcome: 'UNAVAILABLE',
        reason: 'search returned no mer_txnid',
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

    // Replay: a second callback for a settled transaction changes nothing.
    if (payment.status === 'SUCCESS') {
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

    const outcome = classifyGatewayStatus(source);

    // Still in flight, or a status this code has never seen. Neither is a
    // decision; the old code's `let finalStatus = 'FAILED'` default meant an
    // unrecognised status silently killed a payment that was still running.
    if (outcome === 'PENDING' || outcome === 'UNKNOWN') {
      return this.holdUnverified(
        payment,
        payload,
        `gateway status not final: ${String(source.pay_status ?? 'absent')}`,
        source,
      );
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

    // The *only* writer of AWAITING_PAYMENT -> RECEIVED, and only after the
    // server-to-server verification above (docs/hardening-plan.md #5). Do not
    // scatter this transition into other services.
    if (outcome === 'SUCCESS' && updated.printOrderId) {
      await this.prisma.printOrder.update({
        where: { id: updated.printOrderId },
        data: { status: 'RECEIVED' },
      });

      // The counter-desk number is minted here, once the money is confirmed, so
      // abandoned checkouts never consume one. Deliberately not fatal: the
      // payment has already succeeded, and reporting it as failed because a
      // counter row misbehaved would be far worse than an order that needs its
      // serial backfilled by hand.
      try {
        await this.orderSerial.assignSerial(updated.printOrderId);
      } catch (err) {
        this.logger.error(
          `Failed to assign serial to order ${updated.printOrderId}: ${String(err)}`,
        );
      }
    }

    return { success: outcome === 'SUCCESS', settled: true, message: outcome };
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
    try {
      await this.verificationQueue.add(
        'verify',
        { tranId },
        // A distinct jobId keeps duplicate callbacks (success + IPN for the same
        // transaction) from queuing the same work twice.
        { jobId: `verify:${tranId}` },
      );
    } catch (e: any) {
      // Redis being down must not turn into a 500 on the gateway's callback —
      // aamarPay would retry the IPN, and the transaction is already recorded as
      // needing attention.
      this.logger.error(
        `Could not queue reconciliation for ${tranId}: ${e.message}`,
      );
    }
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

import {
  Body,
  Controller,
  Get,
  Post,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
  Logger,
  Res,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { PaymentsService } from './payments.service';
import { InitiatePaymentDto } from './dto/initiatePaymentDto';
import { PublicAuthGuard } from 'src/auth/public-auth.guard';
import { Response } from 'express';
import { ConfigService } from '@nestjs/config';
import { Owner } from 'src/common/decorators/owner.decorator';
import { OwnerContext } from 'src/common/owner-context';

@Controller('payments')
export class PaymentsController {
  private readonly logger = new Logger(PaymentsController.name);

  constructor(
    private paymentService: PaymentsService,
    private configService: ConfigService,
  ) {}

  private flattenPayload(body: any): any {
    const flattened: any = {};
    for (const [k, v] of Object.entries(body ?? {})) {
      flattened[k] = Array.isArray(v) && v.length === 1 ? v[0] : v;
    }
    return flattened;
  }

  /**
   * The callback fields, wherever this particular return leg happened to put
   * them.
   *
   * aamarPay does not treat the three return URLs alike. A completed payment is
   * POSTed to `success_url` as a form, which is what §2 of
   * docs/aamarpay-integration.md describes — but a customer who cancels on the
   * checkout page, or whose payment is declined, is sent back to `cancel_url` /
   * `fail_url` by an ordinary browser **redirect**, i.e. a GET with the fields
   * (when there are any) in the query string. There is no POST body on that leg,
   * and there was no GET route to receive it, so the browser got a 404 from Nest
   * and the customer was stranded on an API URL instead of `/your-prints`.
   *
   * Query first, body second: on the POST leg the query is empty, and on the GET
   * leg the body is. A body value wins a collision because a form field is the
   * shape aamarPay documents.
   */
  private mergeCallbackFields(body: any, query: any): any {
    return this.flattenPayload({ ...(query ?? {}), ...(body ?? {}) });
  }

  /**
   * Pull our transaction id out of a callback body.
   *
   * **aamarPay calls it `mer_txnid`, not `tran_id`.** `tran_id` is the field
   * name on the *initiate* request only; every response and every callback
   * renames it to `mer_txnid` (docs/aamarpay-integration.md §2, and the live
   * Search Transaction response). Reading `payload.tran_id` here therefore
   * produced `undefined` on every real callback, so `/success`, `/fail`,
   * `/cancel` and `/ipn` all short-circuited on "missing tran_id" and returned
   * before `validateAndFinalize` was ever called: no verification, no status
   * write, and — because the hold path is what enqueues it — no reconciliation
   * job either. Every payment stayed PENDING and every order stayed
   * AWAITING_PAYMENT no matter what the customer did.
   *
   * `tran_id` is still accepted as a fallback: it costs nothing, and the
   * SSLCommerz integration this was ported from did send that name.
   *
   * Coerced to a trimmed string because these arrive as form fields — a numeric
   * id would otherwise reach `findUnique` as a number and match nothing.
   */
  private extractTranId(payload: any): string | null {
    for (const value of [payload?.mer_txnid, payload?.tran_id]) {
      if (typeof value === 'string' && value.trim() !== '') {
        return value.trim();
      }
      if (typeof value === 'number' && Number.isFinite(value)) {
        return String(value);
      }
    }
    return null;
  }

  @UseGuards(PublicAuthGuard)
  @Post('init')
  @HttpCode(HttpStatus.OK)
  async initialize(
    @Body() initiatePayment: InitiatePaymentDto,
    @Owner() owner: OwnerContext,
  ) {
    // No amount crosses this boundary: the service prices the order itself.
    // No identity crosses it either — `owner` is the session, and the service
    // refuses an order that session does not own (#7).
    return this.paymentService.createPaymentSession({
      owner,
      printOrderId: initiatePayment.printOrderId,
      customerInfo: {
        name: initiatePayment.cus_name,
        email: initiatePayment.cus_email,
        address: initiatePayment.cus_add1,
        phone: initiatePayment.cus_phone,
      },
    });
  }

  /**
   * The one path every gateway callback takes.
   *
   * `/success`, `/fail` and `/cancel` are three unauthenticated URLs that anyone
   * can POST to, so which one was hit is a *hint about the redirect* and nothing
   * more. `/fail` used to write `status: 'FAILED'` straight from the body, which
   * meant a known `tran_id` was enough to sabotage a real paid transaction
   * (docs/hardening-plan.md #9). The transaction is now decided only by
   * `validateAndFinalize`, which asks aamarPay directly (#8).
   *
   * `fallbackStatus` is what the *browser* is told when the payment did not
   * succeed — it is never written anywhere.
   */
  private async settleAndRedirect(
    payload: any,
    res: Response,
    fallbackStatus: 'failed' | 'cancelled',
  ) {
    const tranId = this.extractTranId(payload);
    const frontendUrl =
      this.configService.get<string>('FRONTEND_URL') || 'http://localhost:3000';

    if (!tranId) {
      // Loud, because this is unreachable in normal operation: aamarPay always
      // names the transaction. Silence here is what let the `tran_id` bug run
      // in production — every callback took this branch and nothing said so.
      this.logger.error(
        `Callback carried no transaction id; fields: [${Object.keys(payload).join(', ')}]`,
      );
      return res.redirect(
        `${frontendUrl}/your-prints?status=failed&reason=missing_tran_id`,
      );
    }

    const result = await this.paymentService.validateAndFinalize(
      tranId,
      payload,
    );

    // A verified success on the /fail URL is still a success: the gateway's
    // record outranks the URL the browser happened to land on.
    if (result.success) {
      return res.redirect(
        `${frontendUrl}/your-prints?status=success&tran_id=${encodeURIComponent(tranId)}`,
      );
    }

    return res.redirect(
      `${frontendUrl}/your-prints?status=${fallbackStatus}` +
        `&tran_id=${encodeURIComponent(tranId)}` +
        `&reason=${encodeURIComponent(result.message)}`,
    );
  }

  /**
   * Per-*transaction*, not per-IP — `AppThrottlerGuard` keys these four routes
   * on `mer_txnid` (#8).
   *
   * A settlement is idempotent and short-circuits once a transaction is SUCCESS,
   * so nothing legitimate needs to ask about the same one repeatedly: aamarPay
   * sends a browser callback and an IPN, the customer may refresh once or twice,
   * and that is the whole of it. Six a minute leaves room for all of that while
   * bounding the 10-second gateway lookup each one can trigger. Notifications
   * about *different* transactions are unaffected, which is the point — the
   * gateway is one host and must not be rate-limited as one caller.
   */
  /**
   * Each return leg is registered twice, for POST *and* GET, because aamarPay
   * uses both and a missing method is a dead end for the customer rather than an
   * error anyone sees. See `mergeCallbackFields`: only the completed-payment leg
   * is reliably a form POST; a cancelled or declined payment comes back as a
   * plain browser redirect, which is a GET.
   *
   * A GET route is no weaker than the POST it mirrors. Nothing in the request
   * decides anything — `validateAndFinalize` asks aamarPay directly (#8) — so
   * the method, like the route name, is a hint about the redirect and nothing
   * more. It is also why these need no CSRF token (csrf.ts) and why the
   * throttler keys them on the transaction (AppThrottlerGuard).
   */
  @Post('success')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  async paymentSuccess(
    @Body() body: any,
    @Res() res: Response,
    @Query() query?: any,
  ) {
    return this.settleAndRedirect(
      this.mergeCallbackFields(body, query),
      res,
      'failed',
    );
  }

  @Get('success')
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  async paymentSuccessRedirect(@Query() query: any, @Res() res: Response) {
    return this.paymentSuccess(null, res, query);
  }

  @Post('fail')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  async failedPayment(
    @Body() body: any,
    @Res() res: Response,
    @Query() query?: any,
  ) {
    return this.settleAndRedirect(
      this.mergeCallbackFields(body, query),
      res,
      'failed',
    );
  }

  @Get('fail')
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  async failedPaymentRedirect(@Query() query: any, @Res() res: Response) {
    return this.failedPayment(null, res, query);
  }

  @Post('cancel')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  async canceledPayment(
    @Body() body: any,
    @Res() res: Response,
    @Query() query?: any,
  ) {
    return this.settleAndRedirect(
      this.mergeCallbackFields(body, query),
      res,
      'cancelled',
    );
  }

  @Get('cancel')
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  async canceledPaymentRedirect(@Query() query: any, @Res() res: Response) {
    return this.canceledPayment(null, res, query);
  }

  @Post('ipn')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  async aamarPayIPN(@Body() body: any) {
    const payload = this.flattenPayload(body);
    const tranId = this.extractTranId(payload);

    if (!tranId) {
      this.logger.error(
        `IPN carried no transaction id; fields: [${Object.keys(payload).join(', ')}]`,
      );
      return { detail: 'Missing tran_id' };
    }

    const result = await this.paymentService.validateAndFinalize(
      tranId,
      payload,
    );
    return { detail: result.message };
  }
}

import {
  Body,
  Controller,
  Post,
  UseGuards,
  HttpCode,
  HttpStatus,
  Logger,
  Res,
} from '@nestjs/common';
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
    for (const [k, v] of Object.entries(body)) {
      flattened[k] = Array.isArray(v) && v.length === 1 ? v[0] : v;
    }
    return flattened;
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
    body: any,
    res: Response,
    fallbackStatus: 'failed' | 'cancelled',
  ) {
    const payload = this.flattenPayload(body);
    const tranId = payload.tran_id;
    const frontendUrl =
      this.configService.get<string>('FRONTEND_URL') || 'http://localhost:3000';

    if (!tranId) {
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

  @Post('success')
  @HttpCode(HttpStatus.OK)
  async paymentSuccess(@Body() body: any, @Res() res: Response) {
    return this.settleAndRedirect(body, res, 'failed');
  }

  @Post('fail')
  @HttpCode(HttpStatus.OK)
  async failedPayment(@Body() body: any, @Res() res: Response) {
    return this.settleAndRedirect(body, res, 'failed');
  }

  @Post('cancel')
  @HttpCode(HttpStatus.OK)
  async canceledPayment(@Body() body: any, @Res() res: Response) {
    return this.settleAndRedirect(body, res, 'cancelled');
  }

  @Post('ipn')
  @HttpCode(HttpStatus.OK)
  async aamarPayIPN(@Body() body: any) {
    const payload = this.flattenPayload(body);
    const tranId = payload.tran_id;

    if (!tranId) {
      return { detail: 'Missing tran_id' };
    }

    const result = await this.paymentService.validateAndFinalize(
      tranId,
      payload,
    );
    return { detail: result.message };
  }
}

import { Body, Controller, Post, UseGuards, HttpCode, HttpStatus, Logger, Req, Res } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { InitiatePaymentDto } from './dto/initiatePaymentDto';
import { PublicAuthGuard } from 'src/auth/public-auth.guard';
import { AuthGuard } from 'src/auth/auth.guard';
import { Request, Response } from 'express';
import { ConfigService } from '@nestjs/config';

@Controller('payments')
export class PaymentsController {
    private readonly logger = new Logger(PaymentsController.name);

    constructor(
       private paymentService: PaymentsService,
       private configService: ConfigService
    ) {}

    private flattenPayload(body: any): any {
        const flattened: any = {};
        for (const [k, v] of Object.entries(body)) {
           flattened[k] = (Array.isArray(v) && v.length === 1) ? v[0] : v;
        }
        return flattened;
    }

    @UseGuards(PublicAuthGuard)
    @Post('init')
    @HttpCode(HttpStatus.OK)
    async initialize(@Body() initiatePayment: InitiatePaymentDto, @Req() req: any) {
        return this.paymentService.createPaymentSession({
           userId: req?.user?.sub,
           amount: initiatePayment.total_amount,
           currency: initiatePayment.currency,
           customerInfo: {
               name: initiatePayment.cus_name,
               email: initiatePayment.cus_email,
               address: initiatePayment.cus_add1,
               phone: initiatePayment.cus_phone,
           }
        });
    }

    @Post('success')
    @HttpCode(HttpStatus.OK)
    async paymentSuccess(@Body() body: any, @Res() res: Response) {
        const payload = this.flattenPayload(body);
        const tranId = payload.tran_id;
        const frontendUrl = this.configService.get<string>('FRONTEND_URL') || 'http://localhost:3000';
        
        if (!tranId) {
           return res.redirect(`${frontendUrl}/your-prints?status=failed&reason=missing_tran_id`);
        }
        
        const result = await this.paymentService.validateAndFinalize(tranId, payload);
        
        if (result.success) {
            return res.redirect(`${frontendUrl}/your-prints?status=success&tran_id=${tranId}`);
        }
        return res.redirect(`${frontendUrl}/your-prints?status=failed&tran_id=${tranId}&reason=${result.message}`);
    }

    @Post('fail')
    @HttpCode(HttpStatus.OK)
    async failedPayment(@Body() body: any, @Res() res: Response) {
        const payload = this.flattenPayload(body);
        const tranId = payload.tran_id;
        const frontendUrl = this.configService.get<string>('FRONTEND_URL') || 'http://localhost:3000';

        if (tranId) {
            await this.paymentService.handleFailed(tranId, payload);
        }
        
        return res.redirect(`${frontendUrl}/your-prints?status=failed&tran_id=${tranId}`);
    }

    @Post('cancel')
    @HttpCode(HttpStatus.OK)
    async canceledPayment(@Body() body: any, @Res() res: Response) {
        const payload = this.flattenPayload(body);
        const tranId = payload.tran_id;
        const frontendUrl = this.configService.get<string>('FRONTEND_URL') || 'http://localhost:3000';

        if (tranId) {
            await this.paymentService.handleCancelled(tranId, payload);
        }

        return res.redirect(`${frontendUrl}/your-prints?status=cancelled&tran_id=${tranId}`);
    }

    @Post('ipn')
    @HttpCode(HttpStatus.OK)
    async sslCommerzIPN(@Body() body: any) {
        const payload = this.flattenPayload(body);
        const tranId = payload.tran_id;

        if (!tranId) {
            return { detail: 'Missing tran_id' };
        }

        const result = await this.paymentService.validateAndFinalize(tranId, payload);
        return { detail: result.message };
    }
}

import { Body, Controller, Post, UseGuards, HttpCode, HttpStatus, Logger } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { InitiatePaymentDto } from './dto/initiatePaymentDto';
import { PublicAuthGuard } from 'src/auth/public-auth.guard';
import { AuthGuard } from 'src/auth/auth.guard';
import { AbilitiesGuard } from 'src/casl/abilities.guard';
import { CheckAbility } from 'src/casl/abilities.decorator';
import { Action } from 'src/casl/actionEnum';

@Controller('payments')
export class PaymentsController {
    private readonly logger = new Logger(PaymentsController.name);

    constructor(private paymentService: PaymentsService) {}

    @UseGuards(PublicAuthGuard)
    @Post('init')
    @HttpCode(HttpStatus.OK)
    async initialize(@Body() initiatePayment: InitiatePaymentDto) {
       return this.paymentService.initiatePayment(initiatePayment);
    }

    // Webhook endpoints - should be protected with webhook signature validation
    // For now, keeping them public but should add signature validation
    @Post('success-validation')
    @HttpCode(HttpStatus.OK)
    async paymentValidation(@Body() body: any) {
        // TODO: Add webhook signature validation here
        // Validate SSLCommerz signature to ensure request is legitimate
        this.logger.log('Payment success webhook received');
        this.logger.debug(`Transaction ID: ${body.tran_id || 'N/A'}`);
        // Don't log full body as it may contain sensitive data
        return { received: true, status: 'success' };
    }

    @Post('failed')
    @HttpCode(HttpStatus.OK)
    async failedPayment(@Body() body: any) {
        // TODO: Add webhook signature validation here
        this.logger.warn('Payment failed webhook received');
        this.logger.debug(`Transaction ID: ${body.tran_id || 'N/A'}`);
        return { received: true, status: 'failed' };
    }

    @Post('canceled')
    @HttpCode(HttpStatus.OK)
    async canceledPayment(@Body() body: any) {
        // TODO: Add webhook signature validation here
        this.logger.log('Payment canceled webhook received');
        this.logger.debug(`Transaction ID: ${body.tran_id || 'N/A'}`);
        return { received: true, status: 'canceled' };
    }
}

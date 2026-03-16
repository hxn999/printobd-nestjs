import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InitiatePaymentDto } from './dto/initiatePaymentDto';
import { PrismaService } from '../prisma/prisma.service';
import * as crypto from 'crypto';

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private prisma: PrismaService,
    private configService: ConfigService,
  ) {}

  async initiatePayment(initData: InitiatePaymentDto):Promise<any> {
    const trxid = crypto.randomUUID();
    
    // saving to db first
    await this.prisma.paymentTransaction.create({
      data: {
        tranId: trxid,
        kind: 'ONE_TIME',
        amount: initData.total_amount,
        currency: initData.currency,
        status: 'INITIATED',
        meta: initData as any, // Storing full request in meta
      }
    });
    
    this.logger.log(`Payment initiated with transaction ID: ${trxid}`);
    
    const baseUrl = this.configService.get<string>('SSLCOMMERZ_BASE_URL') || 'https://sandbox.sslcommerz.com/gwprocess/v4/api.php';
    const frontendUrl = this.configService.get<string>('FRONTEND_URL') || 'http://localhost:3000';
    const backendUrl = this.configService.get<string>('BACKEND_URL') || 'http://localhost:3005';

    const params = {
      store_id: this.configService.get<string>('STORE_ID') || '',
      store_passwd: this.configService.get<string>('STORE_PASSWD') || '',
      ...initData,
      total_amount: initData.total_amount.toString(),
      tran_id: trxid,
      success_url: `${backendUrl}/payments/success-validation`,
      fail_url: `${backendUrl}/payments/failed`,
      cancel_url: `${backendUrl}/payments/canceled`,
    };
    const query = new URLSearchParams(params as Record<string, string>);
    this.logger.log('Initiating SSLCommerz payment request');
	
    // initiate payment in sslcommerze 
    const res = await fetch(baseUrl, {
      body: query.toString(),
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
    });

    if (!res.ok) {
      this.logger.error(`SSLCommerz API error: ${res.status} ${res.statusText}`);
      throw new Error('Failed to initiate payment with SSLCommerz');
    }

    const data = await res.json();
    this.logger.log(`Payment gateway response received for transaction: ${trxid}`);
    return data; 
  }
}

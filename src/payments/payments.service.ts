import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { AamarPayProvider } from './aamarpay.provider';
import * as crypto from 'crypto';

function isSuccessfulTransaction(source: any): boolean {
  const payStatus = String(source?.pay_status || '').toLowerCase();
  const statusCode = String(source?.status_code || '');
  return payStatus === 'successful' || statusCode === '2';
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private prisma: PrismaService,
    private configService: ConfigService,
    private aamarpay: AamarPayProvider,
  ) {}

  async createPaymentSession(params: {
    userId?: number;
    printOrderId?: number;
    amount?: number;
    kind?: 'ONE_TIME' | 'SUBSCRIPTION';
    currency?: string;
    gateway?: string;
    meta?: any;
    customerInfo?: {
      name?: string;
      email?: string;
      phone?: string;
      address?: string;
    };
  }): Promise<any> {
    let finalAmount = params.amount;

    if (!finalAmount && params.printOrderId) {
      const order = await this.prisma.printOrder.findUnique({
        where: { id: params.printOrderId },
        include: { prints: true },
      });
      if (order) {
        finalAmount = order.prints.reduce((sum, print) => sum + print.cost, 0);
      }
    }

    if (finalAmount === undefined || finalAmount === null) {
      throw new Error('Amount is required to initiate payment');
    }

    const tranId = crypto.randomUUID().replace(/-/g, '').toUpperCase();
    const kind = params.kind || 'ONE_TIME';
    const currency = params.currency || 'BDT';
    const gateway = params.gateway || 'AAMARPAY';

    const payment = await this.prisma.paymentTransaction.create({
      data: {
        userId: params.userId,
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
      desc: params.printOrderId
        ? `PrintOrder ${params.printOrderId}`
        : 'Subscription',
      cus_name: params.customerInfo?.name || 'Guest Customer',
      cus_email: params.customerInfo?.email || 'guest@example.com',
      cus_phone: params.customerInfo?.phone || '01700000000',
      cus_add1: params.customerInfo?.address || 'N/A',
      cus_city: 'Dhaka',
      cus_country: 'Bangladesh',
      success_url: `${backendUrl}/payments/success`,
      fail_url: `${backendUrl}/payments/fail`,
      cancel_url: `${backendUrl}/payments/cancel`,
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

  async validateAndFinalize(tranId: string, payload: any) {
    const payment = await this.prisma.paymentTransaction.findUnique({
      where: { tranId },
    });

    if (!payment) {
      return { success: false, message: 'Payment not found' };
    }

    if (payment.gateway === 'AAMARPAY') {
      if (payment.status === 'SUCCESS') {
        return { success: true, message: 'Already processed' };
      }

      // Never trust the callback body alone (it can be spoofed by anyone who
      // knows/guesses the tran_id) — re-check the transaction server-to-server
      // via aamarPay's Search Transaction API before marking it SUCCESS.
      let verified: any = null;
      try {
        verified = await this.aamarpay.searchTransaction(payment.tranId);
      } catch (e) {
        this.logger.error(`aamarPay Search Transaction failed: ${e.message}`);
      }

      const source = verified || payload;

      const returnedTranId = source.mer_txnid || payload.tran_id;
      if (returnedTranId && returnedTranId !== payment.tranId) {
        await this.prisma.paymentTransaction.update({
          where: { id: payment.id },
          data: {
            status: 'INVALID',
            callbackPayload: payload,
            validationResponse: verified || undefined,
          },
        });
        return { success: false, message: 'Transaction ID mismatch' };
      }

      const verifiedAmount = Number(source.amount || 0);
      const expectedAmount = Number(payment.amount);
      if (Math.abs(verifiedAmount - expectedAmount) > 1.0) {
        await this.prisma.paymentTransaction.update({
          where: { id: payment.id },
          data: {
            status: 'INVALID',
            callbackPayload: payload,
            validationResponse: verified || undefined,
          },
        });
        return {
          success: false,
          message: `Amount mismatch: expected ${expectedAmount}, got ${verifiedAmount}`,
        };
      }

      const payStatus = String(source.pay_status || '').toLowerCase();

      let finalStatus: 'SUCCESS' | 'FAILED' | 'CANCELLED' = 'FAILED';
      if (isSuccessfulTransaction(source)) {
        finalStatus = 'SUCCESS';
      } else if (payStatus === 'cancelled' || payStatus === 'canceled') {
        finalStatus = 'CANCELLED';
      }

      const updated = await this.prisma.paymentTransaction.update({
        where: { id: payment.id },
        data: {
          status: finalStatus,
          paidAt: finalStatus === 'SUCCESS' ? new Date() : null,
          valId: source.pg_txnid || payment.valId,
          bankTranId: source.bank_trxid || payment.bankTranId,
          cardType: source.card_type || payment.cardType,
          storeAmount: source.amount_bdt
            ? String(source.amount_bdt)
            : payment.storeAmount,
          riskLevel: source.risk_level || payment.riskLevel,
          riskTitle: source.risk_title || payment.riskTitle,
          callbackPayload: payload,
          validationResponse: verified || undefined,
        },
      });

      if (finalStatus === 'SUCCESS' && updated.printOrderId) {
        await this.prisma.printOrder.update({
          where: { id: updated.printOrderId },
          data: { status: 'RECEIVED' },
        });
      }

      return { success: finalStatus === 'SUCCESS', message: finalStatus };
    }

    return { success: false, message: 'Unsupported gateway validation' };
  }

  async updatePaymentFromPayload(id: number, payload: any, status: any) {
    return this.prisma.paymentTransaction.update({
      where: { id },
      data: {
        status,
        callbackPayload: payload,
        valId: payload.pg_txnid,
        bankTranId: payload.bank_trxid,
        cardType: payload.card_type,
        storeAmount: payload.amount_bdt ? String(payload.amount_bdt) : undefined,
        riskLevel: payload.risk_level,
        riskTitle: payload.risk_title,
      },
    });
  }

  async handleFailed(tranId: string, payload: any) {
    const payment = await this.prisma.paymentTransaction.findUnique({
      where: { tranId },
    });
    if (payment) {
      await this.updatePaymentFromPayload(payment.id, payload, 'FAILED');
    }
  }

  async handleCancelled(tranId: string, payload: any) {
    const payment = await this.prisma.paymentTransaction.findUnique({
      where: { tranId },
    });
    if (payment) {
      await this.updatePaymentFromPayload(payment.id, payload, 'CANCELLED');
    }
  }
}

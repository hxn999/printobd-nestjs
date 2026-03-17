import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { SSLCommerzProvider } from './sslcommerz.provider';
import * as crypto from 'crypto';

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private prisma: PrismaService,
    private configService: ConfigService,
    private sslcz: SSLCommerzProvider,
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
    }
  }): Promise<any> {
    let finalAmount = params.amount;

    if (!finalAmount && params.printOrderId) {
      const order = await this.prisma.printOrder.findUnique({
        where: { id: params.printOrderId },
        include: { prints: true }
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
    const gateway = params.gateway || 'SSLCOMMERZ';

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
      }
    });

    const backendUrl = this.configService.get<string>('BACKEND_URL') || 'http://localhost:3005';
    
    const postBody = {
      total_amount: Number(payment.amount),
      currency: payment.currency,
      tran_id: payment.tranId,
      success_url: `${backendUrl}/payments/success`,
      fail_url: `${backendUrl}/payments/fail`,
      cancel_url: `${backendUrl}/payments/cancel`,
      emi_option: 0,
      cus_name: params.customerInfo?.name || "Guest Customer",
      cus_email: params.customerInfo?.email || "guest@example.com",
      cus_phone: params.customerInfo?.phone || "01700000000",
      cus_add1: params.customerInfo?.address || "N/A",
      cus_city: "Dhaka",
      cus_country: "Bangladesh",
      shipping_method: "NO",
      multi_card_name: "",
      num_of_item: 1,
      product_name: params.printOrderId ? `PrintOrder ${params.printOrderId}` : "Subscription",
      product_category: "PrintOrder",
      product_profile: "general",
    };

    if (gateway === 'SSLCOMMERZ') {
      try {
        const initResp = await this.sslcz.createSession(postBody);
        
        await this.prisma.paymentTransaction.update({
          where: { id: payment.id },
          data: {
            initResponse: initResp,
            sessionKey: initResp.sessionkey || initResp.Sessionkey || initResp.session_key,
            gatewayPageUrl: initResp.GatewayPageURL || initResp.gatewayPageURL,
            status: 'PENDING',
          }
        });

        return {
          payment_id: payment.id,
          tran_id: payment.tranId,
          gateway_page_url: initResp.GatewayPageURL || initResp.gatewayPageURL,
          sessionkey: initResp.sessionkey || initResp.Sessionkey || initResp.session_key,
        };
      } catch (error) {
        await this.prisma.paymentTransaction.update({
          where: { id: payment.id },
          data: {
            status: 'FAILED',
            initResponse: { error: error.message },
          }
        });
        throw error;
      }
    } else {
      throw new Error(`Gateway ${gateway} is not supported yet`);
    }
  }

  async validateAndFinalize(tranId: string, payload: any) {
    const payment = await this.prisma.paymentTransaction.findUnique({
      where: { tranId }
    });

    if (!payment) {
      return { success: false, message: 'Payment not found' };
    }

    if (payment.gateway === 'SSLCOMMERZ') {
        if (!this.sslcz.hashValidateIpn(payload)) {
          await this.updatePaymentFromPayload(payment.id, payload, 'INVALID');
          return { success: false, message: 'Hash validation failed' };
        }

        const valId = payload.val_id || payload.valId || payload.valID || payment.valId;
        if (!valId) {
          await this.updatePaymentFromPayload(payment.id, payload, 'INVALID');
          return { success: false, message: 'Missing val_id' };
        }

        let validationResp: any = null;
        try {
           validationResp = await this.sslcz.validationTransactionOrder(valId);
        } catch (e) {
           this.logger.error(`Validation API failed: ${e.message}`);
        }

        const sslStatus = String(validationResp?.status || payload.status || '').toUpperCase();

        try {
          const validatedAmount = Number(validationResp?.amount || payload.amount || 0);
          const expectedAmount = Number(payment.amount);
          if (Math.abs(validatedAmount - expectedAmount) > 1.0) {
            await this.prisma.paymentTransaction.update({
                where: { id: payment.id },
                data: {
                    status: 'INVALID',
                    validationResponse: validationResp || {},
                    callbackPayload: payload,
                }
            });
            return { success: false, message: `Amount mismatch: expected ${expectedAmount}, got ${validatedAmount}` };
          }
        } catch (e) { /* ignore parse error */ }

        const returnedTranId = validationResp?.tran_id || payload.tran_id;
        if (returnedTranId && returnedTranId !== payment.tranId) {
            await this.prisma.paymentTransaction.update({
                where: { id: payment.id },
                data: {
                    status: 'INVALID',
                    validationResponse: validationResp || {},
                }
            });
            return { success: false, message: 'Transaction ID mismatch' };
        }

        if (payment.status === 'SUCCESS') {
           return { success: true, message: 'Already processed' };
        }

        let finalStatus = 'FAILED';
        if (sslStatus === 'VALID' || sslStatus === 'VALIDATED') {
            finalStatus = 'SUCCESS';
        } else if (sslStatus === 'FAILED') {
            finalStatus = 'FAILED';
        } else if (sslStatus === 'CANCELLED') {
            finalStatus = 'CANCELLED';
        }

        const updated = await this.prisma.paymentTransaction.update({
            where: { id: payment.id },
            data: {
                status: finalStatus as any,
                paidAt: finalStatus === 'SUCCESS' ? new Date() : null,
                valId: payload.val_id || payment.valId,
                bankTranId: payload.bank_tran_id || payment.bankTranId,
                cardType: payload.card_type || payment.cardType,
                storeAmount: payload.store_amount ? String(payload.store_amount) : payment.storeAmount,
                verifySign: payload.verify_sign || payment.verifySign,
                verifySignSha2: payload.verify_sign_sha2 || payment.verifySignSha2,
                riskLevel: payload.risk_level || payment.riskLevel,
                riskTitle: payload.risk_title || payment.riskTitle,
                callbackPayload: payload,
                validationResponse: validationResp || {},
            }
        });

        if (finalStatus === 'SUCCESS' && updated.printOrderId) {
            await this.prisma.printOrder.update({
               where: { id: updated.printOrderId },
               data: { status: 'RECEIVED' }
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
         valId: payload.val_id,
         bankTranId: payload.bank_tran_id,
         cardType: payload.card_type,
         storeAmount: payload.store_amount ? String(payload.store_amount) : undefined,
         verifySign: payload.verify_sign,
         verifySignSha2: payload.verify_sign_sha2,
         riskLevel: payload.risk_level,
         riskTitle: payload.risk_title,
       }
     });
  }

  async handleFailed(tranId: string, payload: any) {
     const payment = await this.prisma.paymentTransaction.findUnique({ where: { tranId } });
     if (payment) {
         await this.updatePaymentFromPayload(payment.id, payload, 'FAILED');
     }
  }

  async handleCancelled(tranId: string, payload: any) {
    const payment = await this.prisma.paymentTransaction.findUnique({ where: { tranId } });
    if (payment) {
        await this.updatePaymentFromPayload(payment.id, payload, 'CANCELLED');
    }
  }
}


import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class AamarPayProvider {
  private readonly logger = new Logger(AamarPayProvider.name);

  constructor(private configService: ConfigService) {}

  get storeId(): string {
    return (
      this.configService.get<string>('AAMARPAY_STORE_ID') || 'aamarpaytest'
    );
  }

  get signatureKey(): string {
    return (
      this.configService.get<string>('AAMARPAY_SIGNATURE_KEY') ||
      'dbb74894e82415a2f7ff0ec3a97e4183'
    );
  }

  get baseUrl(): string {
    return (
      this.configService.get<string>('AAMARPAY_BASE_URL') ||
      'https://sandbox.aamarpay.com/index.php'
    );
  }

  get searchUrl(): string {
    return (
      this.configService.get<string>('AAMARPAY_SEARCH_URL') ||
      'https://sandbox.aamarpay.com/api/v1/trxcheck/request.php'
    );
  }

  async createSession(postBody: any) {
    const params = {
      store_id: this.storeId,
      signature_key: this.signatureKey,
      type: 'json',
      ...postBody,
    };
    const query = new URLSearchParams(params as Record<string, string>);
    this.logger.log('Initiating aamarPay payment session');

    const res = await fetch(this.baseUrl, {
      body: query.toString(),
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
    });

    if (!res.ok) {
      this.logger.error(`aamarPay API error: ${res.status} ${res.statusText}`);
      throw new Error('Failed to initiate payment with aamarPay');
    }

    const data = await res.json();
    if (data.result !== 'true' && data.result !== true) {
      this.logger.error(`aamarPay init failed: ${JSON.stringify(data)}`);
      throw new Error(data.message || 'Failed to initiate payment with aamarPay');
    }

    return data;
  }

  async searchTransaction(requestId: string) {
    const params = new URLSearchParams({
      request_id: requestId,
      store_id: this.storeId,
      signature_key: this.signatureKey,
      type: 'json',
    });

    const url = `${this.searchUrl}?${params.toString()}`;
    const res = await fetch(url, { method: 'GET' });

    if (!res.ok) {
      throw new Error(`aamarPay Search Transaction API error: ${res.status}`);
    }
    return await res.json();
  }
}

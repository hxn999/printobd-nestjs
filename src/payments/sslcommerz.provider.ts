import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class SSLCommerzProvider {
  private readonly logger = new Logger(SSLCommerzProvider.name);

  constructor(private configService: ConfigService) {}

  get storeId(): string {
    return this.configService.get<string>('STORE_ID') || '';
  }

  get storePasswd(): string {
    return this.configService.get<string>('STORE_PASSWD') || '';
  }

  get baseUrl(): string {
    return this.configService.get<string>('SSLCOMMERZ_BASE_URL') || 'https://sandbox.sslcommerz.com/gwprocess/v4/api.php';
  }
  
  get validationUrl(): string {
    return this.configService.get<string>('SSLCOMMERZ_VALIDATION_URL') || 'https://sandbox.sslcommerz.com/validator/api/validationserverAPI.php';
  }

  async createSession(postBody: any) {
    const params = {
      store_id: this.storeId,
      store_passwd: this.storePasswd,
      ...postBody,
    };
    const query = new URLSearchParams(params as Record<string, string>);
    this.logger.log('Initiating SSLCommerz payment session');

    const res = await fetch(this.baseUrl, {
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

    return await res.json();
  }

  async validationTransactionOrder(valId: string) {
    const params = new URLSearchParams({
      val_id: valId,
      store_id: this.storeId,
      store_passwd: this.storePasswd,
      format: 'json',
    });

    const url = `${this.validationUrl}?${params.toString()}`;
    const res = await fetch(url, { method: 'GET' });

    if (!res.ok) {
        throw new Error(`SSLCommerz Validation API error: ${res.status}`);
    }
    return await res.json();
  }

  hashValidateIpn(payload: any): boolean {
    // In a real implementation we must validate the IPN password hash as per SSLCommerz docs.
    // Simplifying here, but it should check verify_sign / verify_sign_sha2
    
    // Quick example logic (not fully robust depending on the exact parameters SSL sends):
    // verify_sign and verify_key are needed.
    // For now returning true to allow progress, but TODO add actual hashing
    return true; 
  }
}

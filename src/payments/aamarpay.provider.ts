import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class AamarPayProvider {
  private readonly logger = new Logger(AamarPayProvider.name);

  /** Verification runs inside a callback request; it must not hang one. */
  static readonly SEARCH_TIMEOUT_MS = 10_000;

  constructor(private configService: ConfigService) {}

  /**
   * No `||` fallbacks here on purpose (docs/hardening-plan.md #10). All four
   * keys are already in `REQUIRED` in env.validation.ts, so a missing value
   * fails the boot health check instead of silently paying against aamarPay's
   * sandbox in production — where orders would look paid while no money moves.
   */
  get storeId(): string {
    return this.configService.get<string>('AAMARPAY_STORE_ID')!;
  }

  get signatureKey(): string {
    return this.configService.get<string>('AAMARPAY_SIGNATURE_KEY')!;
  }

  get baseUrl(): string {
    return this.configService.get<string>('AAMARPAY_BASE_URL')!;
  }

  get searchUrl(): string {
    return this.configService.get<string>('AAMARPAY_SEARCH_URL')!;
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

  /**
   * Server-to-server transaction lookup — the only evidence that is allowed to
   * mark a payment SUCCESS (docs/hardening-plan.md #8).
   *
   * Every failure mode throws rather than returning something ambiguous, because
   * the caller fails *closed* on a throw. An unbounded `fetch` would be the one
   * exception: it would hang the callback request until the gateway's own TCP
   * timeout, so it is bounded explicitly.
   */
  async searchTransaction(requestId: string) {
    const params = new URLSearchParams({
      request_id: requestId,
      store_id: this.storeId,
      signature_key: this.signatureKey,
      type: 'json',
    });

    const url = `${this.searchUrl}?${params.toString()}`;
    const res = await fetch(url, {
      method: 'GET',
      signal: AbortSignal.timeout(AamarPayProvider.SEARCH_TIMEOUT_MS),
    });

    if (!res.ok) {
      throw new Error(`aamarPay Search Transaction API error: ${res.status}`);
    }

    // aamarPay has been known to answer with an HTML error page or a bare
    // string on a bad request. `res.json()` would throw anyway; parsing the text
    // ourselves makes the reason readable in the log that records the refusal.
    const body = await res.text();
    try {
      return JSON.parse(body);
    } catch {
      throw new Error(
        `aamarPay Search Transaction returned non-JSON: ${body.slice(0, 200)}`,
      );
    }
  }
}

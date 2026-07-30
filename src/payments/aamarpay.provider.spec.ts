import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { AamarPayProvider } from './aamarpay.provider';

/**
 * The transport half of docs/hardening-plan.md #8.
 *
 * `PaymentsService` fails *closed* on a throw and only ever settles on a parsed
 * object, so every ambiguous answer from aamarPay has to become an exception
 * here. A method that returned `{}` or a half-parsed body on an HTML error page
 * would push the ambiguity up into the decision, which is where the original
 * bug lived. `fetch` is stubbed throughout — nothing in this file touches the
 * network.
 */
describe('AamarPayProvider', () => {
  let provider: AamarPayProvider;
  let fetchMock: jest.Mock;

  const env: Record<string, string> = {
    AAMARPAY_STORE_ID: 'store-1',
    AAMARPAY_SIGNATURE_KEY: 'SIGNATURE-SECRET',
    AAMARPAY_BASE_URL: 'https://gw.test/init',
    AAMARPAY_SEARCH_URL: 'https://gw.test/search',
  };

  const respond = (init: {
    ok?: boolean;
    status?: number;
    text?: string;
    json?: any;
  }) => ({
    ok: init.ok ?? true,
    status: init.status ?? 200,
    statusText: 'Test',
    text: async () => init.text ?? JSON.stringify(init.json ?? {}),
    json: async () => init.json ?? JSON.parse(init.text ?? '{}'),
  });

  beforeEach(async () => {
    fetchMock = jest.fn();
    global.fetch = fetchMock as any;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AamarPayProvider,
        {
          provide: ConfigService,
          useValue: { get: (key: string) => env[key] },
        },
      ],
    }).compile();

    provider = module.get(AamarPayProvider);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('searchTransaction', () => {
    it('bounds the request with a timeout', async () => {
      // An unbounded fetch here hangs the gateway's own callback request until
      // aamarPay's TCP timeout — the callback is not a background job.
      const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');
      fetchMock.mockResolvedValue(respond({ json: { mer_txnid: 'TRAN1' } }));

      await provider.searchTransaction('TRAN1');

      expect(timeoutSpy).toHaveBeenCalledWith(AamarPayProvider.SEARCH_TIMEOUT_MS);
      expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    });

    it('asks for the transaction by request_id, with credentials', async () => {
      fetchMock.mockResolvedValue(respond({ json: { mer_txnid: 'TRAN1' } }));

      await provider.searchTransaction('TRAN1');

      const url = new URL(fetchMock.mock.calls[0][0]);
      expect(url.origin + url.pathname).toBe('https://gw.test/search');
      expect(url.searchParams.get('request_id')).toBe('TRAN1');
      expect(url.searchParams.get('store_id')).toBe('store-1');
      expect(url.searchParams.get('signature_key')).toBe('SIGNATURE-SECRET');
      expect(url.searchParams.get('type')).toBe('json');
    });

    it('returns the parsed record when the gateway answers properly', async () => {
      fetchMock.mockResolvedValue(
        respond({ json: { mer_txnid: 'TRAN1', pay_status: 'Successful' } }),
      );

      await expect(provider.searchTransaction('TRAN1')).resolves.toEqual({
        mer_txnid: 'TRAN1',
        pay_status: 'Successful',
      });
    });

    it('throws when the transport fails, rather than returning nothing', async () => {
      fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));

      await expect(provider.searchTransaction('TRAN1')).rejects.toThrow(
        'ECONNREFUSED',
      );
    });

    it('propagates the abort as an error when the request times out', async () => {
      fetchMock.mockRejectedValue(
        Object.assign(new Error('The operation was aborted'), {
          name: 'TimeoutError',
        }),
      );

      await expect(provider.searchTransaction('TRAN1')).rejects.toThrow(
        /aborted/,
      );
    });

    it.each([
      [400, 'a bad request'],
      [401, 'rejected credentials'],
      [500, 'a gateway fault'],
    ])('throws on HTTP %i (%s), naming the status', async (status) => {
      fetchMock.mockResolvedValue(respond({ ok: false, status, text: '{}' }));

      await expect(provider.searchTransaction('TRAN1')).rejects.toThrow(
        new RegExp(String(status)),
      );
    });

    it('throws with a readable reason on an HTML error page', async () => {
      // `res.json()` would throw a bare SyntaxError here, which tells whoever
      // reads the hold reason nothing about what the gateway actually said.
      fetchMock.mockResolvedValue(
        respond({ text: '<html><body>Gateway Error</body></html>' }),
      );

      await expect(provider.searchTransaction('TRAN1')).rejects.toThrow(
        /non-JSON: <html>/,
      );
    });

    it('throws on a bare string body', async () => {
      fetchMock.mockResolvedValue(respond({ text: 'Invalid Request' }));

      await expect(provider.searchTransaction('TRAN1')).rejects.toThrow(
        /non-JSON: Invalid Request/,
      );
    });

    it('truncates a long body instead of pasting it into the log', async () => {
      fetchMock.mockResolvedValue(respond({ text: 'x'.repeat(5000) }));

      const error = await provider
        .searchTransaction('TRAN1')
        .catch((e: Error) => e);

      expect((error as Error).message).toHaveLength(
        'aamarPay Search Transaction returned non-JSON: '.length + 200,
      );
    });

    it('does not put the signature key in the error it throws', async () => {
      // The reason string ends up in a log line via `holdUnverified`, and the
      // signature key is a live API credential.
      fetchMock.mockResolvedValue(respond({ ok: false, status: 500, text: '' }));

      const error = await provider
        .searchTransaction('TRAN1')
        .catch((e: Error) => e);

      expect((error as Error).message).not.toContain('SIGNATURE-SECRET');
    });
  });

  describe('createSession', () => {
    const postBody = { tran_id: 'TRAN1', amount: 101, currency: 'BDT' };

    it('posts the order form with the store credentials attached', async () => {
      fetchMock.mockResolvedValue(
        respond({ json: { result: 'true', payment_url: 'https://gw.test/pay' } }),
      );

      await provider.createSession(postBody);

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://gw.test/init');
      expect(init.method).toBe('POST');
      const sent = new URLSearchParams(init.body);
      expect(sent.get('store_id')).toBe('store-1');
      expect(sent.get('signature_key')).toBe('SIGNATURE-SECRET');
      expect(sent.get('type')).toBe('json');
      expect(sent.get('tran_id')).toBe('TRAN1');
      expect(sent.get('amount')).toBe('101');
    });

    it('returns the session when the gateway accepts it', async () => {
      fetchMock.mockResolvedValue(
        respond({ json: { result: 'true', payment_url: 'https://gw.test/pay' } }),
      );

      await expect(provider.createSession(postBody)).resolves.toMatchObject({
        payment_url: 'https://gw.test/pay',
      });
    });

    it('accepts a boolean result, which the gateway also sends', async () => {
      fetchMock.mockResolvedValue(
        respond({ json: { result: true, payment_url: 'https://gw.test/pay' } }),
      );

      await expect(provider.createSession(postBody)).resolves.toMatchObject({
        payment_url: 'https://gw.test/pay',
      });
    });

    it('throws on an HTTP error rather than returning a urlless object', async () => {
      // A resolved call with no `payment_url` would be stored as a live session
      // the customer can never reach.
      fetchMock.mockResolvedValue(respond({ ok: false, status: 502, text: '{}' }));

      await expect(provider.createSession(postBody)).rejects.toThrow(
        /Failed to initiate payment/,
      );
    });

    it('throws the gateway’s own message when it refuses the session', async () => {
      fetchMock.mockResolvedValue(
        respond({ json: { result: 'false', message: 'Invalid store id' } }),
      );

      await expect(provider.createSession(postBody)).rejects.toThrow(
        'Invalid store id',
      );
    });

    it('throws even when the refusal carries no message', async () => {
      fetchMock.mockResolvedValue(respond({ json: { result: 'false' } }));

      await expect(provider.createSession(postBody)).rejects.toThrow(
        /Failed to initiate payment/,
      );
    });
  });

  describe('configuration', () => {
    it.each([
      ['storeId', 'AAMARPAY_STORE_ID'],
      ['signatureKey', 'AAMARPAY_SIGNATURE_KEY'],
      ['baseUrl', 'AAMARPAY_BASE_URL'],
      ['searchUrl', 'AAMARPAY_SEARCH_URL'],
    ])('reads %s straight from %s with no fallback', (getter, key) => {
      // #10: these used to be `|| 'aamarpaytest'` / `|| sandbox.aamarpay.com`,
      // so a missing prod value meant payments ran against the sandbox and
      // orders looked paid while no money moved. `validateEnv` is now the only
      // thing standing between a missing key and a boot failure, which only
      // works while nothing here supplies a default.
      expect((provider as any)[getter]).toBe(env[key]);
    });
  });
});

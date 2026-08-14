import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { autoMock } from '../test/auto-mock';

describe('PaymentsController', () => {
  let controller: PaymentsController;
  let payments: { validateAndFinalize: jest.Mock; createPaymentSession: jest.Mock };
  let res: { redirect: jest.Mock };

  beforeEach(async () => {
    payments = {
      validateAndFinalize: jest
        .fn()
        .mockResolvedValue({ success: false, message: 'FAILED' }),
      createPaymentSession: jest.fn().mockResolvedValue({}),
    };
    res = { redirect: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [PaymentsController],
      providers: [
        { provide: PaymentsService, useValue: payments },
        {
          provide: ConfigService,
          useValue: { get: jest.fn().mockReturnValue('https://app.test') },
        },
      ],
    })
      .useMocker(autoMock)
      .compile();

    controller = module.get<PaymentsController>(PaymentsController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  /**
   * Guards docs/hardening-plan.md #9. `/payments/fail` and `/payments/cancel`
   * are unauthenticated URLs that used to write `status` — and `valId`,
   * `bankTranId`, `riskLevel` — straight from the POST body. A known `tran_id`
   * was therefore enough to flip a real paid transaction to FAILED and poison
   * its audit record.
   *
   * The service no longer exposes any "apply this status" method, so the only
   * thing left to assert here is that every callback route goes through the
   * verify-then-decide path and that the route name never reaches the data.
   */
  describe('callback routes are evidence-free', () => {
    // `mer_txnid`, not `tran_id`. That is what aamarPay actually posts — see
    // PaymentsController.extractTranId. This fixture used to say `tran_id`,
    // which is why a suite that passed green sat on top of a callback path that
    // could not settle a single payment in production.
    const body = {
      mer_txnid: 'TRAN1',
      pay_status: 'Failed',
      pg_txnid: 'ATTACKER-PG',
      risk_level: '5',
    };

    it.each([
      ['success', (b: any) => controller.paymentSuccess(b, res as any)],
      ['fail', (b: any) => controller.failedPayment(b, res as any)],
      ['cancel', (b: any) => controller.canceledPayment(b, res as any)],
    ])('/%s verifies with the gateway rather than trusting the body', async (
      _route,
      call,
    ) => {
      await call(body);

      expect(payments.validateAndFinalize).toHaveBeenCalledWith('TRAN1', body);
    });

    it('exposes no method that applies a status from a payload', () => {
      // If one comes back, #9 comes back with it.
      const surface = Object.getOwnPropertyNames(PaymentsService.prototype);

      expect(surface).not.toContain('updatePaymentFromPayload');
      expect(surface).not.toContain('handleFailed');
      expect(surface).not.toContain('handleCancelled');
    });

    it('redirects a verified success even when /fail was the URL hit', async () => {
      // The gateway's record outranks the URL the browser landed on.
      payments.validateAndFinalize.mockResolvedValue({
        success: true,
        message: 'SUCCESS',
      });

      await controller.failedPayment(body, res as any);

      expect(res.redirect).toHaveBeenCalledWith(
        'https://app.test/your-prints?status=success&tran_id=TRAN1',
      );
    });

    it('tells the browser "cancelled" from /cancel without recording it', async () => {
      await controller.canceledPayment(body, res as any);

      expect(res.redirect.mock.calls[0][0]).toContain('status=cancelled');
    });

    it('reports an unavailable verification as a reason, not as a failure state', async () => {
      payments.validateAndFinalize.mockResolvedValue({
        success: false,
        message: 'Payment verification unavailable',
      });

      await controller.paymentSuccess(body, res as any);

      expect(res.redirect.mock.calls[0][0]).toContain(
        'reason=Payment%20verification%20unavailable',
      );
    });

    it('escapes a transaction id taken from the body', async () => {
      await controller.paymentSuccess(
        { ...body, mer_txnid: 'a&b=c' },
        res as any,
      );

      const url = res.redirect.mock.calls[0][0];
      expect(url).toContain('tran_id=a%26b%3Dc');
    });

    it('does not call the service at all without a transaction id', async () => {
      await controller.failedPayment({ pay_status: 'Failed' }, res as any);

      expect(payments.validateAndFinalize).not.toHaveBeenCalled();
      expect(res.redirect.mock.calls[0][0]).toContain('reason=missing_tran_id');
    });

    it('flattens the single-element arrays aamarPay posts', async () => {
      await controller.paymentSuccess(
        { mer_txnid: ['TRAN1'], pay_status: ['Failed'] },
        res as any,
      );

      expect(payments.validateAndFinalize).toHaveBeenCalledWith('TRAN1', {
        mer_txnid: 'TRAN1',
        pay_status: 'Failed',
      });
    });
  });

  /**
   * The regression that made every payment stick in PENDING.
   *
   * aamarPay names our transaction `mer_txnid` in every callback and in the
   * Search Transaction response; `tran_id` is the field name on the *initiate*
   * request only. Reading `payload.tran_id` therefore found nothing on a real
   * callback, and all four routes returned "missing tran_id" before any
   * verification ran — so no payment could ever leave PENDING and no order
   * could ever leave AWAITING_PAYMENT, whether the customer paid, failed or
   * cancelled.
   */
  describe('reading the transaction id aamarPay actually sends', () => {
    it.each([
      ['success', (b: any, c: any) => c.paymentSuccess(b, res as any)],
      ['fail', (b: any, c: any) => c.failedPayment(b, res as any)],
      ['cancel', (b: any, c: any) => c.canceledPayment(b, res as any)],
    ])('/%s settles a real aamarPay callback body', async (_route, call) => {
      // Exactly the shape aamarPay posts: mer_txnid, no tran_id anywhere.
      await call(
        {
          mer_txnid: 'TRAN1',
          pg_txnid: 'AAM123',
          pay_status: 'Successful',
          status_code: '2',
          amount: '101.00',
        },
        controller,
      );

      expect(payments.validateAndFinalize).toHaveBeenCalledWith(
        'TRAN1',
        expect.objectContaining({ mer_txnid: 'TRAN1' }),
      );
    });

    it('settles a real aamarPay IPN body', async () => {
      await controller.aamarPayIPN({
        mer_txnid: 'TRAN1',
        pay_status: 'Successful',
      });

      expect(payments.validateAndFinalize).toHaveBeenCalledWith(
        'TRAN1',
        expect.objectContaining({ mer_txnid: 'TRAN1' }),
      );
    });

    it('still accepts tran_id, the name the SSLCommerz port used', async () => {
      await controller.paymentSuccess({ tran_id: 'TRAN1' }, res as any);

      expect(payments.validateAndFinalize).toHaveBeenCalledWith(
        'TRAN1',
        expect.objectContaining({ tran_id: 'TRAN1' }),
      );
    });

    it('prefers mer_txnid when a body carries both', async () => {
      await controller.paymentSuccess(
        { mer_txnid: 'REAL', tran_id: 'OTHER' },
        res as any,
      );

      expect(payments.validateAndFinalize.mock.calls[0][0]).toBe('REAL');
    });

    it('coerces a numeric id, which a form field can produce', async () => {
      await controller.aamarPayIPN({ mer_txnid: 12345 });

      expect(payments.validateAndFinalize.mock.calls[0][0]).toBe('12345');
    });

    it.each([
      ['an empty string', ''],
      ['whitespace only', '   '],
      ['null', null],
      ['an object', { nested: 'no' }],
    ])('treats %s as no transaction id at all', async (_label, value) => {
      await controller.paymentSuccess({ mer_txnid: value }, res as any);

      expect(payments.validateAndFinalize).not.toHaveBeenCalled();
    });

    it('trims a padded id rather than missing the row', async () => {
      await controller.paymentSuccess({ mer_txnid: ' TRAN1 ' }, res as any);

      expect(payments.validateAndFinalize.mock.calls[0][0]).toBe('TRAN1');
    });

    it('survives an empty body without throwing', async () => {
      await expect(
        controller.paymentSuccess(undefined as any, res as any),
      ).resolves.not.toThrow();

      expect(res.redirect.mock.calls[0][0]).toContain('reason=missing_tran_id');
    });
  });

  /**
   * The bug the customer saw: paying worked, cancelling stranded them.
   *
   * aamarPay only POSTs a form to `success_url`. A customer who cancels on the
   * checkout page — or whose payment is declined — is returned by an ordinary
   * browser redirect, i.e. a **GET** to `cancel_url` / `fail_url` with whatever
   * fields there are in the query string. With POST-only routes Nest answered
   * that with a 404, so the customer was left on an API URL and never reached
   * `/your-prints`, while the identical success flow worked perfectly.
   *
   * These assert the GET leg behaves exactly like the POST one — including
   * landing the browser on `/your-prints` when the redirect carries no fields at
   * all, which is the common shape of a cancel.
   */
  describe('the GET return legs aamarPay uses for cancel and fail', () => {
    it.each([
      ['cancel', (q: any, c: any) => c.canceledPaymentRedirect(q, res as any), 'cancelled'],
      ['fail', (q: any, c: any) => c.failedPaymentRedirect(q, res as any), 'failed'],
      ['success', (q: any, c: any) => c.paymentSuccessRedirect(q, res as any), 'failed'],
    ])(
      'GET /%s verifies from the query string and redirects',
      async (_route, call, fallback) => {
        await call({ mer_txnid: 'TRAN1', pay_status: 'Not-Available' }, controller);

        expect(payments.validateAndFinalize).toHaveBeenCalledWith(
          'TRAN1',
          expect.objectContaining({ mer_txnid: 'TRAN1' }),
        );
        expect(res.redirect.mock.calls[0][0]).toContain(`status=${fallback}`);
      },
    );

    it.each([
      ['cancel', (c: any) => c.canceledPaymentRedirect({}, res as any)],
      ['fail', (c: any) => c.failedPaymentRedirect({}, res as any)],
    ])(
      'GET /%s still lands the browser on /your-prints with no fields at all',
      async (_route, call) => {
        await call(controller);

        expect(payments.validateAndFinalize).not.toHaveBeenCalled();
        expect(res.redirect.mock.calls[0][0]).toContain(
          'https://app.test/your-prints?status=',
        );
      },
    );

    it('reads a query field on the POST leg too, for a mixed callback', async () => {
      // aamarPay has been observed appending the id to the return URL while
      // posting the rest; neither half alone is guaranteed.
      await controller.paymentSuccess({ pay_status: 'Successful' }, res as any, {
        mer_txnid: 'TRAN1',
      });

      expect(payments.validateAndFinalize).toHaveBeenCalledWith('TRAN1', {
        mer_txnid: 'TRAN1',
        pay_status: 'Successful',
      });
    });

    it('lets the posted body win a collision with the query string', async () => {
      await controller.paymentSuccess({ mer_txnid: 'BODY' }, res as any, {
        mer_txnid: 'QUERY',
      });

      expect(payments.validateAndFinalize.mock.calls[0][0]).toBe('BODY');
    });
  });

  /**
   * The IPN is the server-to-server half of the same callback, and it is just as
   * unauthenticated. It takes the identical verify-then-decide path; the only
   * difference is that it answers with JSON instead of a redirect.
   */
  describe('the IPN route', () => {
    it('verifies with the gateway and reports the outcome', async () => {
      payments.validateAndFinalize.mockResolvedValue({
        success: true,
        message: 'SUCCESS',
      });

      const body = { mer_txnid: 'TRAN1', pay_status: 'Successful' };

      await expect(controller.aamarPayIPN(body)).resolves.toEqual({
        detail: 'SUCCESS',
      });
      expect(payments.validateAndFinalize).toHaveBeenCalledWith('TRAN1', body);
    });

    it('does not call the service at all without a transaction id', async () => {
      await expect(
        controller.aamarPayIPN({ pay_status: 'Successful' }),
      ).resolves.toEqual({ detail: 'Missing tran_id' });

      expect(payments.validateAndFinalize).not.toHaveBeenCalled();
    });

    it('reports an unavailable verification rather than claiming failure', async () => {
      payments.validateAndFinalize.mockResolvedValue({
        success: false,
        message: 'Payment verification unavailable',
      });

      await expect(
        controller.aamarPayIPN({ mer_txnid: 'TRAN1' }),
      ).resolves.toEqual({ detail: 'Payment verification unavailable' });
    });

    it('flattens the single-element arrays aamarPay posts', async () => {
      await controller.aamarPayIPN({ mer_txnid: ['TRAN1'], amount: ['101'] });

      expect(payments.validateAndFinalize).toHaveBeenCalledWith('TRAN1', {
        mer_txnid: 'TRAN1',
        amount: '101',
      });
    });
  });

  /**
   * Guards docs/hardening-plan.md #6/#7 at the boundary: the controller must
   * hand the service the *session's* identity and an order id, and nothing that
   * could stand in for a price.
   */
  describe('POST /payments/init', () => {
    it('forwards the session owner and the order id, and no amount', async () => {
      // `amount` cannot reach here through the real pipe (the DTO does not
      // declare it and `forbidNonWhitelisted` rejects it), so this asserts the
      // second line of defence: even handed one, the controller does not pass it.
      await controller.initialize(
        { printOrderId: 42, amount: 1, currency: 'USD' } as any,
        { userId: 7 },
      );

      const arg = payments.createPaymentSession.mock.calls[0][0];
      expect(arg.owner).toEqual({ userId: 7 });
      expect(arg.printOrderId).toBe(42);
      expect(arg).not.toHaveProperty('amount');
      expect(arg).not.toHaveProperty('expectedAmount');
      expect(arg).not.toHaveProperty('currency');
      expect(arg).not.toHaveProperty('userId');
    });

    it('forwards a guest session unchanged', async () => {
      await controller.initialize({ printOrderId: 42 } as any, {
        anonId: 'guest-a',
      });

      expect(payments.createPaymentSession.mock.calls[0][0].owner).toEqual({
        anonId: 'guest-a',
      });
    });
  });
});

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
    const body = {
      tran_id: 'TRAN1',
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

    it('escapes a tran_id taken from the body', async () => {
      await controller.paymentSuccess(
        { ...body, tran_id: 'a&b=c' },
        res as any,
      );

      const url = res.redirect.mock.calls[0][0];
      expect(url).toContain('tran_id=a%26b%3Dc');
    });

    it('does not call the service at all without a tran_id', async () => {
      await controller.failedPayment({ pay_status: 'Failed' }, res as any);

      expect(payments.validateAndFinalize).not.toHaveBeenCalled();
      expect(res.redirect.mock.calls[0][0]).toContain('reason=missing_tran_id');
    });

    it('flattens the single-element arrays aamarPay posts', async () => {
      await controller.paymentSuccess(
        { tran_id: ['TRAN1'], pay_status: ['Failed'] },
        res as any,
      );

      expect(payments.validateAndFinalize).toHaveBeenCalledWith('TRAN1', {
        tran_id: 'TRAN1',
        pay_status: 'Failed',
      });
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

      const body = { tran_id: 'TRAN1', pay_status: 'Successful' };

      await expect(controller.aamarPayIPN(body)).resolves.toEqual({
        detail: 'SUCCESS',
      });
      expect(payments.validateAndFinalize).toHaveBeenCalledWith('TRAN1', body);
    });

    it('does not call the service at all without a tran_id', async () => {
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
        controller.aamarPayIPN({ tran_id: 'TRAN1' }),
      ).resolves.toEqual({ detail: 'Payment verification unavailable' });
    });

    it('flattens the single-element arrays aamarPay posts', async () => {
      await controller.aamarPayIPN({ tran_id: ['TRAN1'], amount: ['101'] });

      expect(payments.validateAndFinalize).toHaveBeenCalledWith('TRAN1', {
        tran_id: 'TRAN1',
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

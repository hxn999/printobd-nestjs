import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { getQueueToken } from '@nestjs/bullmq';
import { getMetadataStorage } from 'class-validator';
import { PaymentsService } from './payments.service';
import { PrismaService } from '../prisma/prisma.service';
import { AamarPayProvider } from './aamarpay.provider';
import { InitiatePaymentDto } from './dto/initiatePaymentDto';
import { PAYMENT_VERIFICATION_QUEUE } from './payment-verification.queue';
import { OrderSerialService } from '../printing/print-order/order-serial.service';
import { fakeCacheService } from '../test/cache-test-double';
import { CacheService } from '../lib/cache/cache.service';

/**
 * Guards docs/hardening-plan.md #6. `POST /payments/init` used to take `amount`
 * from the request body, and `createPaymentSession` only recomputed it when the
 * caller left it blank — so "pay 1 BDT, get a session" worked. The amount now
 * comes from the persisted order and nowhere else; these assertions are on the
 * number that actually reaches the `paymentTransaction` row and the gateway.
 */
describe('PaymentsService (server-side pricing)', () => {
  let service: PaymentsService;
  let prisma: any;
  let aamarpay: { createSession: jest.Mock; searchTransaction: jest.Mock };
  let queue: { add: jest.Mock; getJob: jest.Mock };
  let orderSerial: { assignSerial: jest.Mock };
  let cache = fakeCacheService();

  // 60 + 40 line items + a 1 Tk platform fee = 101 Tk, owned by user 7.
  const order = {
    id: 42,
    status: 'AWAITING_PAYMENT',
    platformFee: 1,
    userId: 7,
    anonId: null,
    // Whose queue this order joins once it is paid for — the printer whose
    // cached queue promotion has to retire.
    printerId: 5,
    prints: [{ cost: 60 }, { cost: 40 }],
  };

  const owner = { userId: 7, anonId: null };
  const params = { owner, printOrderId: 42 };

  beforeEach(async () => {
    prisma = {
      printOrder: {
        findUnique: jest.fn().mockResolvedValue(order),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      paymentTransaction: {
        create: jest.fn().mockImplementation(({ data }: any) =>
          Promise.resolve({ id: 1, ...data }),
        ),
        update: jest.fn().mockResolvedValue({}),
        findUnique: jest.fn(),
        // No live session for the order unless a test says otherwise, so the
        // default path still mints a new one.
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
      // `createPaymentSession` serialises find-or-create for one order inside an
      // interactive transaction. Handing the callback the same mock client keeps
      // every existing assertion on `paymentTransaction.create` working.
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn((fn: any) => fn(prisma)),
    };

    aamarpay = {
      createSession: jest
        .fn()
        .mockResolvedValue({ payment_url: 'https://gw/pay' }),
      searchTransaction: jest.fn(),
    };

    queue = {
      add: jest.fn().mockResolvedValue({ id: 'job-1' }),
      // No job outstanding for this transaction unless a test says otherwise.
      getJob: jest.fn().mockResolvedValue(null),
    };

    orderSerial = { assignSerial: jest.fn().mockResolvedValue('08-100') };
    cache = fakeCacheService();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PaymentsService,
        { provide: PrismaService, useValue: prisma },
        { provide: AamarPayProvider, useValue: aamarpay },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: getQueueToken(PAYMENT_VERIFICATION_QUEUE), useValue: queue },
        { provide: OrderSerialService, useValue: orderSerial },
        { provide: CacheService, useValue: cache },
      ],
    }).compile();

    service = module.get(PaymentsService);
  });

  const createdAmount = () =>
    prisma.paymentTransaction.create.mock.calls[0][0].data.amount;

  it('prices the session from the order, not from the caller', async () => {
    await service.createPaymentSession(params);

    expect(createdAmount()).toBe(101);
    expect(aamarpay.createSession.mock.calls[0][0].amount).toBe(101);
  });

  it('refuses a caller-supplied amount that disagrees with the order', async () => {
    await expect(
      service.createPaymentSession({ ...params, expectedAmount: 1 }),
    ).rejects.toThrow(BadRequestException);

    // Nothing is written and no session is opened at the cheap price.
    expect(prisma.paymentTransaction.create).not.toHaveBeenCalled();
    expect(aamarpay.createSession).not.toHaveBeenCalled();
  });

  it('accepts an internal caller whose own total agrees', async () => {
    await service.createPaymentSession({ ...params, expectedAmount: 101 });

    expect(createdAmount()).toBe(101);
  });

  it('charges the order total even when the agreeing caller is absent', async () => {
    // The old code path: no amount supplied => recompute. It must produce the
    // same number as the cross-checked path, fee included.
    await service.createPaymentSession(params);
    expect(createdAmount()).toBe(101);
  });

  it('includes the platform fee exactly once', async () => {
    prisma.printOrder.findUnique.mockResolvedValue({
      ...order,
      platformFee: 5,
      prints: [{ cost: 10 }, { cost: 10 }, { cost: 10 }],
    });

    await service.createPaymentSession(params);

    expect(createdAmount()).toBe(35);
  });

  it('always charges in BDT regardless of the caller', async () => {
    await service.createPaymentSession({ ...params, currency: 'USD' } as any);

    expect(prisma.paymentTransaction.create.mock.calls[0][0].data.currency).toBe(
      'BDT',
    );
  });

  it('404s an unknown order rather than inventing a price', async () => {
    prisma.printOrder.findUnique.mockResolvedValue(null);

    await expect(service.createPaymentSession(params)).rejects.toThrow(
      NotFoundException,
    );
    expect(prisma.paymentTransaction.create).not.toHaveBeenCalled();
  });

  it('refuses a second session for an order that is already settled', async () => {
    prisma.printOrder.findUnique.mockResolvedValue({
      ...order,
      status: 'RECEIVED',
    });

    await expect(service.createPaymentSession(params)).rejects.toThrow(
      BadRequestException,
    );
    expect(aamarpay.createSession).not.toHaveBeenCalled();
  });

  it('refuses an order with no line items', async () => {
    prisma.printOrder.findUnique.mockResolvedValue({ ...order, prints: [] });

    await expect(service.createPaymentSession(params)).rejects.toThrow(
      BadRequestException,
    );
  });

  it('refuses a subscription, which has no server-side price source', async () => {
    await expect(
      service.createPaymentSession({ ...params, kind: 'SUBSCRIPTION' }),
    ).rejects.toThrow(BadRequestException);

    expect(prisma.printOrder.findUnique).not.toHaveBeenCalled();
  });

  /**
   * A session that the gateway refuses must not leave a row that looks live.
   * The row is written *before* the gateway call on purpose — a session we asked
   * for and never heard back about is exactly the thing that needs a record —
   * so the failure path has to close it out rather than abandon it.
   */
  describe('when the gateway refuses to open a session', () => {
    beforeEach(() => {
      aamarpay.createSession.mockRejectedValue(new Error('gateway down'));
    });

    it('marks the transaction FAILED and rethrows', async () => {
      await expect(service.createPaymentSession(params)).rejects.toThrow(
        'gateway down',
      );

      const update = prisma.paymentTransaction.update.mock.calls.at(-1)[0];
      expect(update.where).toEqual({ id: 1 });
      expect(update.data.status).toBe('FAILED');
      expect(update.data.initResponse).toEqual({ error: 'gateway down' });
    });

    it('leaves the order awaiting payment', async () => {
      // The whole point of #5: only a verified payment promotes an order, and a
      // session that never opened is not a payment.
      await expect(service.createPaymentSession(params)).rejects.toThrow();

      expect(prisma.printOrder.updateMany).not.toHaveBeenCalled();
    });

    it('writes the row as INITIATED, never PENDING, before contacting it', async () => {
      await expect(service.createPaymentSession(params)).rejects.toThrow();

      // PENDING means "the gateway has a session for this"; only the success
      // branch may claim that.
      expect(prisma.paymentTransaction.create.mock.calls[0][0].data.status).toBe(
        'INITIATED',
      );
    });
  });

  it('refuses a gateway it has no integration for', async () => {
    await expect(
      service.createPaymentSession({ ...params, gateway: 'STRIPE' }),
    ).rejects.toThrow(/not supported/);

    expect(aamarpay.createSession).not.toHaveBeenCalled();
  });

  /**
   * Guards docs/hardening-plan.md #7 on the payment side. `POST /payments/init`
   * is public; before this it would open a session against any order id at all,
   * disclosing another customer's total and their gateway page.
   */
  describe('order ownership', () => {
    it("404s a signed-in stranger's order rather than pricing it", async () => {
      await expect(
        service.createPaymentSession({ ...params, owner: { userId: 999 } }),
      ).rejects.toThrow(NotFoundException);

      expect(prisma.paymentTransaction.create).not.toHaveBeenCalled();
      expect(aamarpay.createSession).not.toHaveBeenCalled();
    });

    it('404s an anonymous caller with no session at all', async () => {
      await expect(
        service.createPaymentSession({ ...params, owner: {} }),
      ).rejects.toThrow(NotFoundException);

      expect(aamarpay.createSession).not.toHaveBeenCalled();
    });

    it('lets a guest pay for the order their own anonId owns', async () => {
      prisma.printOrder.findUnique.mockResolvedValue({
        ...order,
        userId: null,
        anonId: 'guest-a',
      });

      await service.createPaymentSession({
        ...params,
        owner: { anonId: 'guest-a' },
      });

      expect(createdAmount()).toBe(101);
    });

    it("refuses a guest holding another guest's anonId", async () => {
      prisma.printOrder.findUnique.mockResolvedValue({
        ...order,
        userId: null,
        anonId: 'guest-a',
      });

      await expect(
        service.createPaymentSession({ ...params, owner: { anonId: 'guest-b' } }),
      ).rejects.toThrow(NotFoundException);
    });

    it('refuses a guest on an order since claimed by an account', async () => {
      // userId set => the order belongs to the account now, whatever anonId the
      // row still carries from before the sign-in.
      prisma.printOrder.findUnique.mockResolvedValue({
        ...order,
        userId: 7,
        anonId: 'guest-a',
      });

      await expect(
        service.createPaymentSession({ ...params, owner: { anonId: 'guest-a' } }),
      ).rejects.toThrow(NotFoundException);
    });

    it('attributes the transaction to the session, not to a caller-named id', async () => {
      await service.createPaymentSession(params);

      expect(prisma.paymentTransaction.create.mock.calls[0][0].data.userId).toBe(
        7,
      );
    });
  });

  /**
   * Guards docs/hardening-plan.md #8, and the plan calls the first of these the
   * single most important test in the repo.
   *
   * The old code caught a verification failure, logged it, and then did
   * `const source = verified || payload` — so any HTTP error, timeout, DNS blip
   * or misconfigured search URL turned an unauthenticated POST into proof of
   * payment. Anyone who knew a `tran_id` could mark an order paid.
   *
   * Every assertion here is about one thing: nothing in the callback body may
   * reach a decision or an authoritative column.
   */
  describe('validateAndFinalize (fail-closed verification)', () => {
    const payment = {
      id: 1,
      tranId: 'TRAN1',
      gateway: 'AAMARPAY',
      status: 'PENDING',
      amount: 101,
      printOrderId: 42,
      // Just created, so the abandonment deadline has not passed. Tests that
      // care about an aged-out session override this.
      createdAt: new Date(),
      meta: {},
      valId: null,
      bankTranId: null,
      cardType: null,
      storeAmount: null,
      riskLevel: null,
      riskTitle: null,
    };

    /** What an attacker would POST: everything correct except the truth. */
    const forgedCallback = {
      tran_id: 'TRAN1',
      mer_txnid: 'TRAN1',
      amount: '101',
      pay_status: 'Successful',
      status_code: '2',
      pg_txnid: 'ATTACKER-PG',
      risk_level: '0',
    };

    /** What the gateway itself says when the payment really did go through. */
    const verifiedSuccess = {
      mer_txnid: 'TRAN1',
      amount: '101',
      pay_status: 'Successful',
      pg_txnid: 'REAL-PG',
      bank_trxid: 'BANK-1',
      card_type: 'VISA',
      amount_bdt: '101',
      risk_level: '0',
      risk_title: 'Safe',
    };

    beforeEach(() => {
      prisma.paymentTransaction.findUnique.mockResolvedValue(payment);
      prisma.paymentTransaction.update.mockImplementation(({ data }: any) =>
        Promise.resolve({ ...payment, ...data }),
      );
    });

    const lastUpdate = () =>
      prisma.paymentTransaction.update.mock.calls.at(-1)[0].data;

    describe('when verification is unavailable', () => {
      it.each([
        ['the search API throws', () => new Error('ECONNREFUSED')],
        ['the search API times out', () => Object.assign(new Error('The operation was aborted'), { name: 'TimeoutError' })],
      ])('%s, a forged successful callback settles nothing', async (_l, err) => {
        aamarpay.searchTransaction.mockRejectedValue(err());

        const result = await service.validateAndFinalize(
          'TRAN1',
          forgedCallback,
        );

        expect(result.success).toBe(false);
        // The transaction keeps whatever state it had — the update carries no
        // `status` key at all, so there is nothing to accidentally set.
        expect(lastUpdate()).not.toHaveProperty('status');
        expect(prisma.printOrder.updateMany).not.toHaveBeenCalled();
      });

      it('does not accept a search response that describes no transaction', async () => {
        aamarpay.searchTransaction.mockResolvedValue({});

        const result = await service.validateAndFinalize(
          'TRAN1',
          forgedCallback,
        );

        expect(result.success).toBe(false);
        expect(lastUpdate()).not.toHaveProperty('status');
      });

      it.each([
        ['null', null],
        ['a bare string', 'Invalid Request'],
        ['an array', [{ mer_txnid: 'TRAN1', pay_status: 'Successful' }]],
      ])('does not accept %s as verification', async (_label, response) => {
        aamarpay.searchTransaction.mockResolvedValue(response);

        await service.validateAndFinalize('TRAN1', forgedCallback);

        expect(lastUpdate()).not.toHaveProperty('status');
        expect(prisma.printOrder.updateMany).not.toHaveBeenCalled();
      });

      it('stores the callback body as evidence and records why it held', async () => {
        aamarpay.searchTransaction.mockRejectedValue(new Error('boom'));

        await service.validateAndFinalize('TRAN1', forgedCallback);

        const data = lastUpdate();
        expect(data.callbackPayload).toEqual(forgedCallback);
        expect(data.meta.verification).toMatchObject({
          state: 'UNAVAILABLE',
          attempts: 1,
        });
      });

      it('queues an out-of-band retry so a real payment is not stranded', async () => {
        aamarpay.searchTransaction.mockRejectedValue(new Error('boom'));

        await service.validateAndFinalize('TRAN1', forgedCallback);

        expect(queue.add).toHaveBeenCalledWith(
          'verify',
          { tranId: 'TRAN1' },
          { jobId: 'verify-TRAN1' },
        );
      });

      it('survives Redis being down without failing the callback', async () => {
        aamarpay.searchTransaction.mockRejectedValue(new Error('boom'));
        queue.add.mockRejectedValue(new Error('redis down'));

        await expect(
          service.validateAndFinalize('TRAN1', forgedCallback),
        ).resolves.toMatchObject({ success: false });
      });

      /**
       * BullMQ ignores an `add` for a jobId that already exists — including one
       * that has already finished. With `removeOnFail: false`, the job kept as
       * the record of an unresolved payment was also the thing that stopped
       * that payment ever being retried again.
       */
      describe('the reconciliation jobId', () => {
        const finishedJob = (state: 'completed' | 'failed') => ({
          isCompleted: jest.fn().mockResolvedValue(state === 'completed'),
          isFailed: jest.fn().mockResolvedValue(state === 'failed'),
          remove: jest.fn().mockResolvedValue(undefined),
        });

        beforeEach(() => {
          aamarpay.searchTransaction.mockRejectedValue(new Error('boom'));
        });

        it.each([['completed'], ['failed']] as const)(
          'clears a %s job so the transaction can be retried again',
          async (state) => {
            const job = finishedJob(state);
            queue.getJob.mockResolvedValue(job);

            await service.validateAndFinalize('TRAN1', forgedCallback);

            expect(job.remove).toHaveBeenCalled();
            expect(queue.add).toHaveBeenCalledWith(
              'verify',
              { tranId: 'TRAN1' },
              { jobId: 'verify-TRAN1' },
            );
          },
        );

        it('leaves an outstanding job alone rather than queuing twice', async () => {
          // A success callback and an IPN arriving together must produce one
          // job, which is what the jobId was for in the first place.
          const running = {
            isCompleted: jest.fn().mockResolvedValue(false),
            isFailed: jest.fn().mockResolvedValue(false),
            remove: jest.fn(),
          };
          queue.getJob.mockResolvedValue(running);

          await service.validateAndFinalize('TRAN1', forgedCallback);

          expect(running.remove).not.toHaveBeenCalled();
          expect(queue.add).not.toHaveBeenCalled();
        });

        it('does not fail the callback when the lookup itself throws', async () => {
          queue.getJob.mockRejectedValue(new Error('redis down'));

          await expect(
            service.validateAndFinalize('TRAN1', forgedCallback),
          ).resolves.toMatchObject({ success: false });
        });
      });
    });

    describe('when the gateway answers', () => {
      it('marks SUCCESS and promotes the order', async () => {
        aamarpay.searchTransaction.mockResolvedValue(verifiedSuccess);

        const result = await service.validateAndFinalize('TRAN1', {
          tran_id: 'TRAN1',
        });

        expect(result.success).toBe(true);
        expect(lastUpdate().status).toBe('SUCCESS');
        expect(lastUpdate().paidAt).toBeInstanceOf(Date);
        expect(prisma.printOrder.updateMany).toHaveBeenCalledWith({
          // The status guard is load-bearing: it stops a replayed callback
          // resetting an order the shop has already moved to PRINTED.
          where: { id: 42, status: 'AWAITING_PAYMENT' },
          data: { status: 'RECEIVED' },
        });
      });

      /**
       * promoteOrder is the single funnel for an order *entering* a shop's
       * queue, so it is the one place on the payment side that has to retire
       * the cached queue — otherwise a customer pays and the job does not
       * appear until the TTL lapses.
       */
      it("retires the printer's cached queue when the order is promoted", async () => {
        aamarpay.searchTransaction.mockResolvedValue(verifiedSuccess);

        await service.validateAndFinalize('TRAN1', { tran_id: 'TRAN1' });

        expect(cache.invalidate).toHaveBeenCalledWith('queue', 5);
      });

      it('does not churn the cache when a replayed callback changes nothing', async () => {
        // Same reasoning as the AWAITING_PAYMENT guard on the update itself: a
        // replay for an order the shop already finished promoted nothing, so
        // there is nothing to retire.
        prisma.printOrder.updateMany.mockResolvedValue({ count: 0 });
        aamarpay.searchTransaction.mockResolvedValue(verifiedSuccess);

        await service.validateAndFinalize('TRAN1', { tran_id: 'TRAN1' });

        expect(cache.invalidate).not.toHaveBeenCalled();
      });

      it('mints the counter serial for the promoted order', async () => {
        aamarpay.searchTransaction.mockResolvedValue(verifiedSuccess);

        await service.validateAndFinalize('TRAN1', { tran_id: 'TRAN1' });

        expect(orderSerial.assignSerial).toHaveBeenCalledWith(42);
      });

      it('still reports success when the serial cannot be minted', async () => {
        // The money is already taken. A counter number that failed to allocate
        // is a backfill job, not a reason to tell the customer the payment died.
        aamarpay.searchTransaction.mockResolvedValue(verifiedSuccess);
        orderSerial.assignSerial.mockRejectedValue(new Error('counter down'));

        const result = await service.validateAndFinalize('TRAN1', {
          tran_id: 'TRAN1',
        });

        expect(result.success).toBe(true);
        expect(lastUpdate().status).toBe('SUCCESS');
      });

      it('mints no serial for a payment that did not succeed', async () => {
        aamarpay.searchTransaction.mockResolvedValue({
          ...verifiedSuccess,
          pay_status: 'Failed',
          status_code: '7',
        });

        await service.validateAndFinalize('TRAN1', { tran_id: 'TRAN1' });

        expect(orderSerial.assignSerial).not.toHaveBeenCalled();
      });

      it('takes its columns from the verified record, not the callback', async () => {
        aamarpay.searchTransaction.mockResolvedValue(verifiedSuccess);

        await service.validateAndFinalize('TRAN1', forgedCallback);

        const data = lastUpdate();
        expect(data.valId).toBe('REAL-PG');
        expect(data.valId).not.toBe('ATTACKER-PG');
        expect(data.validationResponse).toEqual(verifiedSuccess);
        // The body is kept, but only as evidence.
        expect(data.callbackPayload).toEqual(forgedCallback);
      });

      it('believes the gateway over a callback that claims success', async () => {
        aamarpay.searchTransaction.mockResolvedValue({
          ...verifiedSuccess,
          pay_status: 'Failed',
        });

        const result = await service.validateAndFinalize(
          'TRAN1',
          forgedCallback,
        );

        expect(result.success).toBe(false);
        expect(lastUpdate().status).toBe('FAILED');
        expect(prisma.printOrder.updateMany).not.toHaveBeenCalled();
      });

      it('marks INVALID when the verified record names another transaction', async () => {
        aamarpay.searchTransaction.mockResolvedValue({
          ...verifiedSuccess,
          mer_txnid: 'SOMEONE-ELSE',
        });

        const result = await service.validateAndFinalize(
          'TRAN1',
          forgedCallback,
        );

        expect(result.message).toBe('Transaction ID mismatch');
        expect(lastUpdate().status).toBe('INVALID');
      });

      it('marks INVALID when the amount is short by 2 Tk', async () => {
        aamarpay.searchTransaction.mockResolvedValue({
          ...verifiedSuccess,
          amount: '99',
        });

        await service.validateAndFinalize('TRAN1', forgedCallback);

        expect(lastUpdate().status).toBe('INVALID');
        expect(prisma.printOrder.updateMany).not.toHaveBeenCalled();
      });

      it('accepts a 0.5 Tk difference — documents the deliberate tolerance', async () => {
        aamarpay.searchTransaction.mockResolvedValue({
          ...verifiedSuccess,
          amount: '100.5',
        });

        await service.validateAndFinalize('TRAN1', forgedCallback);

        expect(lastUpdate().status).toBe('SUCCESS');
      });

      it('holds rather than invalidating when the amount is absent', async () => {
        // `Number(undefined || 0)` used to make this a 0-Tk "mismatch" and mark a
        // real transaction INVALID.
        const { amount, ...noAmount } = verifiedSuccess;
        aamarpay.searchTransaction.mockResolvedValue(noAmount);

        await service.validateAndFinalize('TRAN1', forgedCallback);

        expect(lastUpdate()).not.toHaveProperty('status');
      });

      it.each([
        ['still pending', 'Pending'],
        ['processing', 'Processing'],
        ['a status this code has never seen', 'Reversed'],
      ])('holds a transaction that is %s instead of failing it', async (_l, status) => {
        // The old `let finalStatus = 'FAILED'` default quietly killed anything
        // that was not recognisably successful or cancelled.
        aamarpay.searchTransaction.mockResolvedValue({
          ...verifiedSuccess,
          pay_status: status,
        });

        await service.validateAndFinalize('TRAN1', forgedCallback);

        expect(lastUpdate()).not.toHaveProperty('status');
        expect(queue.add).toHaveBeenCalled();
      });

      /**
       * aamarPay is not consistent about the case it sends `pay_status` in, and
       * a status the classifier fails to recognise falls to UNKNOWN — which
       * holds. Holding a genuinely settled transaction is fail-*closed*, so it
       * would not lose money, but it would strand every customer behind a
       * dead-lettered reconciliation job until someone read the logs.
       */
      it.each([['successful'], ['Successful'], ['SUCCESSFUL'], ['sUcCeSsFuL']])(
        'reads pay_status %s as success whatever the casing',
        async (spelling) => {
          aamarpay.searchTransaction.mockResolvedValue({
            ...verifiedSuccess,
            pay_status: spelling,
          });

          await service.validateAndFinalize('TRAN1', forgedCallback);

          expect(lastUpdate().status).toBe('SUCCESS');
        },
      );

      it.each([['failed'], ['Failed'], ['FAILED']])(
        'reads pay_status %s as FAILED whatever the casing',
        async (spelling) => {
          aamarpay.searchTransaction.mockResolvedValue({
            ...verifiedSuccess,
            pay_status: spelling,
          });

          await service.validateAndFinalize('TRAN1', forgedCallback);

          expect(lastUpdate().status).toBe('FAILED');
        },
      );

      it.each([
        ['cancelled'],
        ['canceled'],
        ['Cancelled'],
        ['CANCELED'],
      ])('records %s spelling as CANCELLED', async (spelling) => {
        aamarpay.searchTransaction.mockResolvedValue({
          ...verifiedSuccess,
          pay_status: spelling,
        });

        await service.validateAndFinalize('TRAN1', forgedCallback);

        expect(lastUpdate().status).toBe('CANCELLED');
      });

      it('accepts status_code 2 as success', async () => {
        aamarpay.searchTransaction.mockResolvedValue({
          ...verifiedSuccess,
          pay_status: 'whatever',
          status_code: '2',
        });

        await service.validateAndFinalize('TRAN1', forgedCallback);

        expect(lastUpdate().status).toBe('SUCCESS');
      });

      it('accepts a numeric status_code 2, which JSON allows', async () => {
        aamarpay.searchTransaction.mockResolvedValue({
          ...verifiedSuccess,
          pay_status: 'whatever',
          status_code: 2,
        });

        await service.validateAndFinalize('TRAN1', forgedCallback);

        expect(lastUpdate().status).toBe('SUCCESS');
      });

      /**
       * What aamarPay actually returns for a transaction it holds but has
       * received no money for — verified against the live sandbox, where a
       * freshly-initiated session reads `pay_status: "Not-Available"`,
       * `status_code: "0"`, `status_title: "Payment Not Yet Received"`.
       *
       * A cancelled or abandoned checkout stays in that state permanently: the
       * record never acquires a "cancelled" spelling, because nothing was ever
       * processed. It used to classify as UNKNOWN and hold, so every cancelled
       * payment burned the full retry budget and dead-lettered.
       */
      describe('a transaction the gateway has received nothing for', () => {
        const notAttempted = {
          ...verifiedSuccess,
          pay_status: 'Not-Available',
          status_code: '0',
          status_title: 'Payment Not Yet Received',
        };

        const agedPayment = (minutes: number) => ({
          ...payment,
          createdAt: new Date(Date.now() - minutes * 60_000),
        });

        it('holds while the customer could still be paying', async () => {
          prisma.paymentTransaction.findUnique.mockResolvedValue(
            agedPayment(5),
          );
          aamarpay.searchTransaction.mockResolvedValue(notAttempted);

          await service.validateAndFinalize('TRAN1', forgedCallback);

          expect(lastUpdate()).not.toHaveProperty('status');
          expect(queue.add).toHaveBeenCalled();
        });

        it('records why it held, in the gateway\'s own words', async () => {
          prisma.paymentTransaction.findUnique.mockResolvedValue(
            agedPayment(5),
          );
          aamarpay.searchTransaction.mockResolvedValue(notAttempted);

          await service.validateAndFinalize('TRAN1', forgedCallback);

          expect(lastUpdate().meta.verification.reason).toContain(
            'received no payment yet',
          );
        });

        it('settles as CANCELLED once the session is long dead', async () => {
          prisma.paymentTransaction.findUnique.mockResolvedValue(
            agedPayment(60),
          );
          aamarpay.searchTransaction.mockResolvedValue(notAttempted);

          const result = await service.validateAndFinalize(
            'TRAN1',
            forgedCallback,
          );

          expect(lastUpdate().status).toBe('CANCELLED');
          expect(result.success).toBe(false);
          // Settled, so no further retry is queued for it.
          expect(queue.add).not.toHaveBeenCalled();
        });

        it('settles a long-dead "Expired" session as CANCELLED', async () => {
          // What live aamarPay returns for an abandoned checkout whose session
          // timed out (2026-10-14). It used to be UNKNOWN and hold forever.
          prisma.paymentTransaction.findUnique.mockResolvedValue(
            agedPayment(60),
          );
          aamarpay.searchTransaction.mockResolvedValue({
            ...verifiedSuccess,
            pay_status: 'Expired',
            status_code: undefined,
          });

          await service.validateAndFinalize('TRAN1', forgedCallback);

          expect(lastUpdate().status).toBe('CANCELLED');
        });

        it('promotes no order and mints no serial when it expires', async () => {
          prisma.paymentTransaction.findUnique.mockResolvedValue(
            agedPayment(60),
          );
          aamarpay.searchTransaction.mockResolvedValue(notAttempted);

          await service.validateAndFinalize('TRAN1', forgedCallback);

          expect(prisma.printOrder.updateMany).not.toHaveBeenCalled();
          expect(orderSerial.assignSerial).not.toHaveBeenCalled();
        });

        it('never expires a transaction the gateway calls successful', async () => {
          // The deadline may only ever act on the gateway saying "nothing
          // received". A slow success is still a success.
          prisma.paymentTransaction.findUnique.mockResolvedValue(
            agedPayment(600),
          );
          aamarpay.searchTransaction.mockResolvedValue(verifiedSuccess);

          await service.validateAndFinalize('TRAN1', forgedCallback);

          expect(lastUpdate().status).toBe('SUCCESS');
        });

        it('holds rather than expiring when createdAt is unusable', async () => {
          // An unreadable timestamp must not be the thing that settles a
          // payment.
          prisma.paymentTransaction.findUnique.mockResolvedValue({
            ...payment,
            createdAt: undefined,
          });
          aamarpay.searchTransaction.mockResolvedValue(notAttempted);

          await service.validateAndFinalize('TRAN1', forgedCallback);

          expect(lastUpdate()).not.toHaveProperty('status');
        });

        it('reads status_code 0 as not-attempted whatever pay_status says', async () => {
          prisma.paymentTransaction.findUnique.mockResolvedValue(
            agedPayment(60),
          );
          aamarpay.searchTransaction.mockResolvedValue({
            ...verifiedSuccess,
            pay_status: 'some-new-spelling',
            status_code: '0',
          });

          await service.validateAndFinalize('TRAN1', forgedCallback);

          expect(lastUpdate().status).toBe('CANCELLED');
        });

        it('still holds an unrecognised status with no status_code', async () => {
          // UNKNOWN is not eligible for the deadline — only an explicit
          // "nothing received" is.
          prisma.paymentTransaction.findUnique.mockResolvedValue(
            agedPayment(600),
          );
          aamarpay.searchTransaction.mockResolvedValue({
            ...verifiedSuccess,
            pay_status: 'Reversed',
          });

          await service.validateAndFinalize('TRAN1', forgedCallback);

          expect(lastUpdate()).not.toHaveProperty('status');
        });

        it('does not expire a transaction the gateway has no record of', async () => {
          // "aamarPay does not know this id" also describes a wrong signature
          // key; expiring on it would turn a config mistake into mass
          // cancellation.
          prisma.paymentTransaction.findUnique.mockResolvedValue(
            agedPayment(600),
          );
          aamarpay.searchTransaction.mockResolvedValue({
            request_id: 'TRAN1',
            store_id: 'aamarpaytest',
            status: 'Invalid-Data',
          });

          await service.validateAndFinalize('TRAN1', forgedCallback);

          expect(lastUpdate()).not.toHaveProperty('status');
          expect(lastUpdate().meta.verification.reason).toContain(
            'Invalid-Data',
          );
        });
      });

      it('does not read a status_code that merely starts with 2', async () => {
        aamarpay.searchTransaction.mockResolvedValue({
          ...verifiedSuccess,
          pay_status: 'whatever',
          status_code: '20',
        });

        await service.validateAndFinalize('TRAN1', forgedCallback);

        expect(lastUpdate()).not.toHaveProperty('status');
      });
    });

    /**
     * The callback body is evidence and nothing else. These assertions are on
     * the *columns*: it is not enough that the decision comes from the gateway
     * if a field from the body can still reach a stored value alongside it.
     */
    describe('the callback body cannot influence stored columns', () => {
      /**
       * Every field an attacker would want, shaped to look like a paid, cheap
       * transaction belonging to somebody else's order.
       */
      const hostileCallback = {
        tran_id: 'TRAN1',
        printOrderId: 999,
        status: 'SUCCESS',
        amount: '1',
        amount_bdt: '1',
        pay_status: 'Successful',
        status_code: '2',
        pg_txnid: 'ATTACKER-PG',
        bank_trxid: 'ATTACKER-BANK',
        card_type: 'ATTACKER-CARD',
        risk_level: '9',
        risk_title: 'ATTACKER-RISK',
        paidAt: '1999-01-01T00:00:00.000Z',
      };

      it('writes every authoritative column from the verified record', async () => {
        aamarpay.searchTransaction.mockResolvedValue(verifiedSuccess);

        await service.validateAndFinalize('TRAN1', hostileCallback);

        const data = lastUpdate();
        expect(data.valId).toBe('REAL-PG');
        expect(data.bankTranId).toBe('BANK-1');
        expect(data.cardType).toBe('VISA');
        expect(data.storeAmount).toBe('101');
        expect(data.riskLevel).toBe('0');
        expect(data.riskTitle).toBe('Safe');
      });

      it('promotes the order the stored transaction names, not the body', async () => {
        aamarpay.searchTransaction.mockResolvedValue(verifiedSuccess);

        await service.validateAndFinalize('TRAN1', hostileCallback);

        // 42 is the transaction's own `printOrderId`; 999 is the body's.
        expect(prisma.printOrder.updateMany).toHaveBeenCalledWith({
          // The status guard is load-bearing: it stops a replayed callback
          // resetting an order the shop has already moved to PRINTED.
          where: { id: 42, status: 'AWAITING_PAYMENT' },
          data: { status: 'RECEIVED' },
        });
        expect(prisma.printOrder.updateMany).toHaveBeenCalledTimes(1);
      });

      it('lets no key from the body become a column of its own', async () => {
        aamarpay.searchTransaction.mockResolvedValue(verifiedSuccess);

        await service.validateAndFinalize('TRAN1', hostileCallback);

        const data = lastUpdate();
        for (const key of ['printOrderId', 'amount', 'tran_id', 'pay_status']) {
          expect(data).not.toHaveProperty(key);
        }
        // It survives in exactly one place, as evidence.
        expect(data.callbackPayload).toEqual(hostileCallback);
      });

      it("ignores the body's own `status` when the gateway disagrees", async () => {
        // The body says SUCCESS; the gateway says the payment failed.
        aamarpay.searchTransaction.mockResolvedValue({
          ...verifiedSuccess,
          pay_status: 'Failed',
        });

        await service.validateAndFinalize('TRAN1', hostileCallback);

        expect(lastUpdate().status).toBe('FAILED');
        expect(lastUpdate().paidAt).toBeNull();
      });

      it('prices the check against the stored amount, not the body’s', async () => {
        // The body claims 1 Tk both ways; the stored transaction is 101 and the
        // gateway agrees, so this must settle at 101 rather than "match".
        aamarpay.searchTransaction.mockResolvedValue(verifiedSuccess);

        await service.validateAndFinalize('TRAN1', hostileCallback);

        expect(lastUpdate().status).toBe('SUCCESS');
        expect(lastUpdate().storeAmount).toBe('101');
      });

      it('settles nothing from the body when verification is unavailable', async () => {
        aamarpay.searchTransaction.mockRejectedValue(new Error('down'));

        await service.validateAndFinalize('TRAN1', hostileCallback);

        expect(lastUpdate()).not.toHaveProperty('status');
        expect(lastUpdate()).not.toHaveProperty('paidAt');
        expect(prisma.printOrder.updateMany).not.toHaveBeenCalled();
      });
    });

    describe('replay and unknown transactions', () => {
      it('is a no-op for a transaction that is already SUCCESS', async () => {
        prisma.paymentTransaction.findUnique.mockResolvedValue({
          ...payment,
          status: 'SUCCESS',
        });

        const result = await service.validateAndFinalize(
          'TRAN1',
          forgedCallback,
        );

        expect(result).toEqual({ success: true, message: 'Already processed' });
        // Not even a gateway call: there is nothing left to decide.
        expect(aamarpay.searchTransaction).not.toHaveBeenCalled();
        expect(prisma.paymentTransaction.update).not.toHaveBeenCalled();
      });

      /**
       * Promoting the order and minting its serial are both non-fatal on the
       * first pass, so a transaction can legitimately be SUCCESS while its
       * order is still AWAITING_PAYMENT or unnumbered. The replay short-circuit
       * used to return before that could ever be repaired, which left a paying
       * customer's order needing a human.
       */
      it('finishes the order bookkeeping a first pass could not', async () => {
        prisma.paymentTransaction.findUnique.mockResolvedValue({
          ...payment,
          status: 'SUCCESS',
        });

        await service.validateAndFinalize('TRAN1', forgedCallback);

        expect(prisma.printOrder.updateMany).toHaveBeenCalledWith({
          where: { id: 42, status: 'AWAITING_PAYMENT' },
          data: { status: 'RECEIVED' },
        });
        expect(orderSerial.assignSerial).toHaveBeenCalledWith(42);
      });

      it('still reports the replay as processed if the repair fails', async () => {
        prisma.paymentTransaction.findUnique.mockResolvedValue({
          ...payment,
          status: 'SUCCESS',
        });
        prisma.printOrder.updateMany.mockRejectedValue(new Error('db down'));
        orderSerial.assignSerial.mockRejectedValue(new Error('counter down'));

        await expect(
          service.validateAndFinalize('TRAN1', forgedCallback),
        ).resolves.toEqual({ success: true, message: 'Already processed' });
      });

      it('repairs nothing for a settled transaction with no order', async () => {
        prisma.paymentTransaction.findUnique.mockResolvedValue({
          ...payment,
          status: 'SUCCESS',
          printOrderId: null,
        });

        await service.validateAndFinalize('TRAN1', forgedCallback);

        expect(prisma.printOrder.updateMany).not.toHaveBeenCalled();
        expect(orderSerial.assignSerial).not.toHaveBeenCalled();
      });

      it('cannot be downgraded by a failure callback after SUCCESS', async () => {
        // #9: `POST /payments/fail` with a known tran_id used to flip a real
        // paid transaction to FAILED. The replay guard makes that structural —
        // a settled transaction is not re-decided by anything.
        prisma.paymentTransaction.findUnique.mockResolvedValue({
          ...payment,
          status: 'SUCCESS',
        });

        const result = await service.validateAndFinalize('TRAN1', {
          tran_id: 'TRAN1',
          pay_status: 'Failed',
          status_code: '8',
        });

        expect(result).toEqual({ success: true, message: 'Already processed' });
        expect(prisma.paymentTransaction.update).not.toHaveBeenCalled();
        // The order bookkeeping is re-run, but it can only ever move an order
        // *out of* AWAITING_PAYMENT — never back into it, and never backwards
        // from PRINTED or SENT.
        expect(prisma.printOrder.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { id: 42, status: 'AWAITING_PAYMENT' },
          }),
        );
      });

      it('does not re-verify a transaction already marked INVALID as success', async () => {
        // INVALID is not final in the replay sense — it re-verifies — but the
        // gateway still decides, so a forged callback gains nothing.
        prisma.paymentTransaction.findUnique.mockResolvedValue({
          ...payment,
          status: 'INVALID',
        });
        aamarpay.searchTransaction.mockRejectedValue(new Error('down'));

        await service.validateAndFinalize('TRAN1', forgedCallback);

        expect(lastUpdate()).not.toHaveProperty('status');
        expect(prisma.printOrder.updateMany).not.toHaveBeenCalled();
      });

      it('does not call the gateway for a transaction on an unsupported gateway', async () => {
        prisma.paymentTransaction.findUnique.mockResolvedValue({
          ...payment,
          gateway: 'STRIPE',
        });

        const result = await service.validateAndFinalize('TRAN1', forgedCallback);

        expect(result.success).toBe(false);
        expect(aamarpay.searchTransaction).not.toHaveBeenCalled();
        expect(prisma.paymentTransaction.update).not.toHaveBeenCalled();
        // Settled, so no retry is queued — no amount of retrying adds an
        // integration that does not exist.
        expect(queue.add).not.toHaveBeenCalled();
      });

      it('does not write anything for an unknown tran_id', async () => {
        prisma.paymentTransaction.findUnique.mockResolvedValue(null);

        const result = await service.validateAndFinalize('NOPE', forgedCallback);

        expect(result).toEqual({ success: false, message: 'Payment not found' });
        expect(prisma.paymentTransaction.update).not.toHaveBeenCalled();
        expect(queue.add).not.toHaveBeenCalled();
      });
    });

    describe('reconcile (the out-of-band retry)', () => {
      it('throws while the outcome is still unknown, so BullMQ backs off', async () => {
        aamarpay.searchTransaction.mockRejectedValue(new Error('still down'));

        await expect(service.reconcile('TRAN1')).rejects.toThrow(
          /still unverified/,
        );
      });

      it('settles the payment once the gateway comes back', async () => {
        aamarpay.searchTransaction.mockResolvedValue(verifiedSuccess);

        await expect(service.reconcile('TRAN1')).resolves.toMatchObject({
          success: true,
        });
        expect(prisma.printOrder.updateMany).toHaveBeenCalled();
      });

      it('does not invent a callback body', async () => {
        aamarpay.searchTransaction.mockResolvedValue(verifiedSuccess);

        await service.reconcile('TRAN1');

        expect(lastUpdate()).not.toHaveProperty('callbackPayload');
      });

      it('gives up quietly on a transaction that no longer exists', async () => {
        prisma.paymentTransaction.findUnique.mockResolvedValue(null);

        await expect(service.reconcile('GONE')).resolves.toMatchObject({
          success: false,
        });
      });
    });
  });

  /**
   * One order, one live checkout. Two payable aamarPay pages for the same order
   * means a customer can be charged twice for it, and there is no refund path in
   * this service to undo that.
   */
  describe('one live session per order', () => {
    const livePayment = {
      id: 9,
      tranId: 'LIVE1',
      gatewayPageUrl: 'https://gw/pay/live',
      status: 'PENDING',
    };

    it('hands back the existing session rather than opening a second', async () => {
      prisma.paymentTransaction.findFirst.mockResolvedValue(livePayment);

      const result = await service.createPaymentSession(params);

      expect(result).toMatchObject({
        tran_id: 'LIVE1',
        gateway_page_url: 'https://gw/pay/live',
      });
      expect(prisma.paymentTransaction.create).not.toHaveBeenCalled();
      // The whole point: no second page is minted at the gateway either.
      expect(aamarpay.createSession).not.toHaveBeenCalled();
    });

    it('only reuses a session the gateway could still take money on', async () => {
      prisma.paymentTransaction.findFirst.mockResolvedValue(null);

      await service.createPaymentSession(params);

      const where = prisma.paymentTransaction.findFirst.mock.calls[0][0].where;
      expect(where).toMatchObject({ printOrderId: 42, status: 'PENDING' });
      // An INITIATED row has no payment_url to send anyone to, and a session
      // older than the abandonment deadline is dead by our own definition.
      expect(where.gatewayPageUrl).toEqual({ not: null });
      expect(where.createdAt.gte).toBeInstanceOf(Date);
      expect(prisma.paymentTransaction.create).toHaveBeenCalled();
    });

    it('serialises the find-or-create so two inits cannot both create', async () => {
      prisma.paymentTransaction.findFirst.mockResolvedValue(null);

      await service.createPaymentSession(params);

      expect(prisma.$transaction).toHaveBeenCalled();
      expect(prisma.$queryRaw).toHaveBeenCalled();
    });
  });

  /**
   * The sweep exists because `scheduleReconciliation` only ever runs when a
   * callback arrived. Without it, a customer who closed the checkout tab is
   * never asked about, and one whose payment succeeded but whose bookkeeping
   * died half-way stays unfulfillable.
   */
  describe('sweepUnsettled', () => {
    beforeEach(() => {
      prisma.paymentTransaction.findMany.mockResolvedValue([]);
    });

    it('queues verification for stale unsettled transactions', async () => {
      prisma.paymentTransaction.findMany
        .mockResolvedValueOnce([{ tranId: 'OLD1' }, { tranId: 'OLD2' }])
        .mockResolvedValueOnce([]);

      const result = await service.sweepUnsettled();

      expect(result).toMatchObject({ queued: 2 });
      expect(queue.add).toHaveBeenCalledTimes(2);

      const where = prisma.paymentTransaction.findMany.mock.calls[0][0].where;
      expect(where.status).toEqual({ in: ['INITIATED', 'PENDING'] });
      expect(where.createdAt.lt).toBeInstanceOf(Date);
    });

    it('repairs a SUCCESS payment whose order never became fulfillable', async () => {
      prisma.paymentTransaction.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ tranId: 'PAID1', printOrderId: 42 }]);

      const result = await service.sweepUnsettled();

      expect(result).toMatchObject({ repaired: 1 });
      // promoteOrder is idempotent and guarded on AWAITING_PAYMENT, so this is
      // the same write the callback would have made.
      expect(prisma.printOrder.updateMany).toHaveBeenCalledWith({
        where: { id: 42, status: 'AWAITING_PAYMENT' },
        data: { status: 'RECEIVED' },
      });
      expect(orderSerial.assignSerial).toHaveBeenCalledWith(42);
    });

    it('looks for orders left unpromoted or unnumbered', async () => {
      await service.sweepUnsettled();

      const where = prisma.paymentTransaction.findMany.mock.calls[1][0].where;
      expect(where.status).toBe('SUCCESS');
      expect(where.printOrder.OR).toEqual([
        { status: 'AWAITING_PAYMENT' },
        { serialNo: null },
      ]);
    });

    it('does nothing, loudly or otherwise, when there is nothing to do', async () => {
      await expect(service.sweepUnsettled()).resolves.toEqual({
        queued: 0,
        repaired: 0,
      });
      expect(queue.add).not.toHaveBeenCalled();
      expect(prisma.printOrder.updateMany).not.toHaveBeenCalled();
    });
  });

  it('does not accept an amount or a currency on the public DTO', () => {
    // The route is public; if either field comes back the hole comes back with
    // it, whether or not the service still honours it.
    const validated = new Set(
      getMetadataStorage()
        .getTargetValidationMetadatas(
          InitiatePaymentDto,
          InitiatePaymentDto.name,
          false,
          false,
        )
        .map((m) => m.propertyName),
    );

    expect(validated.has('printOrderId')).toBe(true);
    expect(validated.has('amount')).toBe(false);
    expect(validated.has('currency')).toBe(false);
  });
});

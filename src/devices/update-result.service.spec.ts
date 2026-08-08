import { UpdateResultService } from './update-result.service';
import { UpdateResultDto } from './dto/update-result.dto';

describe('UpdateResultService', () => {
  const dto = (over: Partial<UpdateResultDto> = {}): UpdateResultDto =>
    ({
      device_id: 'machine-a',
      attempt_id: '018f9c2a',
      component: 'client',
      from_version: 'v1.0.0',
      to_version: 'v2.0.0',
      result: 'success',
      started_at: '2026-08-08T02:14:00Z',
      finished_at: '2026-08-08T02:18:12Z',
      ...over,
    }) as UpdateResultDto;

  let prisma: any;
  let identity: any;
  let service: UpdateResultService;

  beforeEach(() => {
    prisma = { deviceUpdateResult: { upsert: jest.fn(async () => ({})) } };
    identity = { resolve: jest.fn(async () => ({ id: 5 })) };
    service = new UpdateResultService(prisma, identity);
  });

  it('is idempotent on (device, attempt, component)', async () => {
    // The device retries from disk until acknowledged, so the same attempt
    // arriving twice is expected — a 409 or a duplicate row would both be wrong.
    await service.record(1, dto());

    expect(prisma.deviceUpdateResult.upsert.mock.calls[0][0].where).toEqual({
      deviceRowId_attemptId_component: {
        deviceRowId: 5,
        attemptId: '018f9c2a',
        component: 'client',
      },
    });
  });

  it('treats the two components of one attempt as separate rows', async () => {
    await service.record(1, dto({ component: 'client' }));
    await service.record(1, dto({ component: 'updater' }));

    const keys = prisma.deviceUpdateResult.upsert.mock.calls.map(
      (c: any) => c[0].where.deviceRowId_attemptId_component.component,
    );
    expect(keys).toEqual(['client', 'updater']);
  });

  it('parses the RFC3339 timestamps the device sends', async () => {
    await service.record(1, dto());

    const data = prisma.deviceUpdateResult.upsert.mock.calls[0][0].update;
    expect(data.startedAt).toEqual(new Date('2026-08-08T02:14:00Z'));
    expect(data.finishedAt).toEqual(new Date('2026-08-08T02:18:12Z'));
  });

  it('truncates detail to the column width', async () => {
    await service.record(1, dto({ detail: 'x'.repeat(900) }));

    const data = prisma.deviceUpdateResult.upsert.mock.calls[0][0].update;
    expect(data.detail).toHaveLength(500);
  });

  it('stores a log tail as sent', async () => {
    await service.record(
      1,
      dto({ result: 'crash_loop_rollback', log_tail: 'panic: x' }),
    );

    const data = prisma.deviceUpdateResult.upsert.mock.calls[0][0].update;
    expect(data.logTail).toBe('panic: x');
  });

  it('records a deferral, which is the system working rather than a failure', async () => {
    await service.record(1, dto({ result: 'deferred_busy' }));

    const data = prisma.deviceUpdateResult.upsert.mock.calls[0][0].update;
    expect(data.result).toBe('deferred_busy');
  });

  it('defaults absent versions to empty strings rather than null', async () => {
    await service.record(
      1,
      dto({ from_version: undefined, to_version: undefined }),
    );

    const data = prisma.deviceUpdateResult.upsert.mock.calls[0][0].update;
    expect(data.fromVersion).toBe('');
    expect(data.toVersion).toBe('');
  });

  /**
   * The severity split is the difference between a page and a dashboard row.
   * `swap_failed`/`start_failed` mean the device may not be running anything;
   * `smoke_failed`/`stop_timeout` are the *good* failures, where it refused to
   * proceed and kept the old version; a deferral is not a failure at all.
   */
  describe('severity', () => {
    let errorSpy: jest.SpyInstance;
    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
      errorSpy = jest
        .spyOn((service as any).logger, 'error')
        .mockImplementation(() => {});
      warnSpy = jest
        .spyOn((service as any).logger, 'warn')
        .mockImplementation(() => {});
    });

    afterEach(() => jest.restoreAllMocks());

    it.each(['swap_failed', 'start_failed'])(
      'logs %s at error — the machine may not be running anything',
      async (result) => {
        await service.record(1, dto({ result }));
        expect(errorSpy).toHaveBeenCalled();
        expect(warnSpy).not.toHaveBeenCalled();
      },
    );

    it.each(['smoke_failed', 'stop_timeout', 'download_failed'])(
      'logs %s at warn — the old version is still running',
      async (result) => {
        await service.record(1, dto({ result }));
        expect(warnSpy).toHaveBeenCalled();
        expect(errorSpy).not.toHaveBeenCalled();
      },
    );

    it.each(['success', 'deferred_busy', 'deferred_window'])(
      'stays quiet for %s',
      async (result) => {
        await service.record(1, dto({ result }));
        expect(errorSpy).not.toHaveBeenCalled();
        expect(warnSpy).not.toHaveBeenCalled();
      },
    );
  });
});

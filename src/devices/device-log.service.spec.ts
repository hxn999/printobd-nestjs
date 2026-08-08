import { DeviceLogService } from './device-log.service';
import { DeviceLogBatchDto } from './dto/device-log-batch.dto';

describe('DeviceLogService', () => {
  const event = (over: Record<string, unknown> = {}) => ({
    seq: 1,
    ts_ms: 1_770_000_000_000,
    level: 'info',
    component: 'worker',
    message: 'order planned',
    ...over,
  });

  const batch = (over: Partial<DeviceLogBatchDto> = {}): DeviceLogBatchDto =>
    ({
      device_id: 'machine-a',
      source: 'client',
      events: [event()],
      ...over,
    }) as DeviceLogBatchDto;

  let prisma: any;
  let identity: any;
  let service: DeviceLogService;

  beforeEach(() => {
    prisma = {
      deviceLogEvent: { createMany: jest.fn(async () => ({ count: 1 })) },
      deviceLogGap: { create: jest.fn(async () => ({})) },
    };
    identity = { resolve: jest.fn(async () => ({ id: 5, printerId: 7 })) };
    service = new DeviceLogService(prisma, identity);
  });

  it('deduplicates rather than erroring on a replayed batch', async () => {
    // The device holds records until acknowledged and re-sends anything it is
    // unsure about, so the same batch arriving twice is the normal case. A
    // non-2xx here would make it back off and retry the same duplicates more
    // slowly, forever.
    await service.ingest(1, batch());

    expect(prisma.deviceLogEvent.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ skipDuplicates: true }),
    );
  });

  it('reports how many rows were actually new', async () => {
    prisma.deviceLogEvent.createMany.mockResolvedValue({ count: 0 });

    const directive = await service.ingest(1, batch());

    // A full replay is a success with nothing accepted, not a failure.
    expect(directive).toEqual({ accepted: 0 });
  });

  it('keys each row by the device row, source and sequence', async () => {
    await service.ingest(1, batch());

    const [row] = prisma.deviceLogEvent.createMany.mock.calls[0][0].data;
    expect(row).toEqual(
      expect.objectContaining({
        deviceRowId: 5,
        source: 'client',
        seq: BigInt(1),
        tsMs: BigInt(1_770_000_000_000),
      }),
    );
  });

  it('normalises level case so DEBUG and debug are one value', async () => {
    await service.ingest(1, batch({ events: [event({ level: 'warn' })] }));

    const [row] = prisma.deviceLogEvent.createMany.mock.calls[0][0].data;
    expect(row.level).toBe('WARN');
  });

  it('truncates an over-long message instead of losing the batch', async () => {
    await service.ingest(
      1,
      batch({ events: [event({ message: 'x'.repeat(500) })] }),
    );

    const [row] = prisma.deviceLogEvent.createMany.mock.calls[0][0].data;
    expect(row.message).toHaveLength(200);
  });

  it('accepts an empty batch without touching the database', async () => {
    const directive = await service.ingest(1, batch({ events: [] }));

    expect(directive).toEqual({ accepted: 0 });
    expect(prisma.deviceLogEvent.createMany).not.toHaveBeenCalled();
  });

  it('accepts a batch whose events field is absent entirely', async () => {
    const directive = await service.ingest(1, batch({ events: undefined }));

    expect(directive).toEqual({ accepted: 0 });
  });

  it('normalises a null order_id rather than storing undefined', async () => {
    await service.ingest(1, batch({ events: [event({ order_id: null })] }));

    const [row] = prisma.deviceLogEvent.createMany.mock.calls[0][0].data;
    expect(row.orderId).toBeNull();
  });

  describe('dropped records', () => {
    it('records a gap marker showing where the hole is', async () => {
      // "How many were lost" is far less useful than "lost between these two
      // sequence numbers", which is what makes a gap readable in context.
      await service.ingest(
        1,
        batch({
          dropped: 42,
          events: [event({ seq: 100 }), event({ seq: 150 })],
        }),
      );

      expect(prisma.deviceLogGap.create).toHaveBeenCalledWith({
        data: {
          deviceRowId: 5,
          source: 'client',
          dropped: BigInt(42),
          seqLow: BigInt(100),
          seqHigh: BigInt(150),
        },
      });
    });

    it('records a gap even when the batch carries no events to bound it', async () => {
      await service.ingest(1, batch({ dropped: 7, events: [] }));

      const data = prisma.deviceLogGap.create.mock.calls[0][0].data;
      expect(data.dropped).toBe(BigInt(7));
      expect(data.seqLow).toBeNull();
      expect(data.seqHigh).toBeNull();
    });

    it('writes nothing when nothing was dropped', async () => {
      await service.ingest(1, batch({ dropped: 0 }));

      expect(prisma.deviceLogGap.create).not.toHaveBeenCalled();
    });
  });

  it('resolves the device through the identity service, not from the body alone', async () => {
    await service.ingest(1, batch());

    expect(identity.resolve).toHaveBeenCalledWith(1, 'machine-a');
  });
});

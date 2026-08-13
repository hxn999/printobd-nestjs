import { DeviceInventoryService } from './device-inventory.service';

describe('DeviceInventoryService', () => {
  const row = (over: any = {}) => ({
    id: 1,
    deviceId: 'machine-abc123',
    printerId: 7,
    printer: { name: 'Gulshan branch' },
    arch: 'linux-arm64',
    channel: 'stable',
    clientVersion: 'v2.0.0',
    updaterVersion: 'v2.0.0',
    clientState: 'idle',
    installedVersions: ['v1.9.0', 'v2.0.0'],
    pendingConfirm: false,
    pinnedVersion: null,
    pinReason: null,
    held: false,
    uptimeS: 3600,
    diskFreeBytes: BigInt('8589934592'),
    lastCheckInAt: new Date('2026-01-02T03:04:05Z'),
    firstSeenAt: new Date('2025-12-01T00:00:00Z'),
    ...over,
  });

  let prisma: any;
  let service: DeviceInventoryService;

  beforeEach(() => {
    prisma = {
      device: {
        findMany: jest.fn(async () => [row()]),
        count: jest.fn(async () => 1),
      },
    };
    service = new DeviceInventoryService(prisma);
  });

  it('converts diskFreeBytes, which JSON cannot serialise', async () => {
    // 8 GiB overflows Int, which is why the column is BigInt — and
    // JSON.stringify throws on a BigInt rather than rounding it, so leaving it
    // raw makes the whole response a 500.
    const result = await service.findAll({ page: 1, limit: 10 });

    expect(result.data[0].diskFreeBytes).toBe(8589934592);
    expect(() => JSON.stringify(result)).not.toThrow();
  });

  it('keeps a null disk reading null rather than turning it into 0', async () => {
    // A device that has never reported one is not a device with a full disk.
    prisma.device.findMany.mockResolvedValue([row({ diskFreeBytes: null })]);

    const result = await service.findAll({ page: 1, limit: 10 });

    expect(result.data[0].diskFreeBytes).toBeNull();
  });

  it('exposes deviceId, the string an allowlist is actually made of', async () => {
    // Release.deviceAllowlist stores the reported machine-id, not Device.id.
    // A picker built on the numeric key would produce an allowlist that
    // silently matches nothing in CheckInService.pickCandidate.
    const result = await service.findAll({ page: 1, limit: 10 });

    expect(result.data[0].deviceId).toBe('machine-abc123');
    expect(result.data[0].printerName).toBe('Gulshan branch');
  });

  it('does not filter by printer or user — the whole fleet is the point', async () => {
    // A release manager cannot canary a machine they cannot see. If a `where`
    // ever appears here, the allowlist picker starts showing a subset and the
    // feature quietly stops working for the people it exists for.
    await service.findAll({ page: 1, limit: 10 });

    expect(prisma.device.findMany.mock.calls[0][0].where).toBeUndefined();
  });

  it('orders by last check-in so live machines are at the top', async () => {
    await service.findAll({ page: 1, limit: 10 });

    expect(prisma.device.findMany.mock.calls[0][0].orderBy).toEqual({
      lastCheckInAt: 'desc',
    });
  });

  it('paginates with the same meta shape as every other list endpoint', async () => {
    prisma.device.count.mockResolvedValue(25);

    const result = await service.findAll({ page: 3, limit: 10 });

    expect(prisma.device.findMany.mock.calls[0][0]).toEqual(
      expect.objectContaining({ skip: 20, take: 10 }),
    );
    expect(result.meta).toEqual({
      total: 25,
      page: 3,
      limit: 10,
      lastPage: 3,
    });
  });
});

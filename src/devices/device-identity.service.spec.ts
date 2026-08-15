import { NotFoundException } from '@nestjs/common';
import { DeviceIdentityService } from './device-identity.service';
import { fakeCacheService } from '../test/cache-test-double';

/**
 * The security-relevant question about `device_id` is not "does it resolve" but
 * "what can it decide". These assert the answer is: nothing the caller had not
 * already proven.
 */
describe('DeviceIdentityService', () => {
  const printer = { findUnique: jest.fn() };
  const device = { upsert: jest.fn() };
  const prisma = { printer, device } as any;
  const cache = fakeCacheService();
  const service = new DeviceIdentityService(prisma, cache as any);

  beforeEach(() => {
    jest.clearAllMocks();
    printer.findUnique.mockResolvedValue({ id: 7 });
    device.upsert.mockImplementation(async (args: any) => ({
      id: 99,
      ...args.create,
    }));
  });

  it('resolves the printer from the session user, never from the body', async () => {
    await service.resolve(42, 'machine-a');

    expect(printer.findUnique).toHaveBeenCalledWith({
      where: { connectedUserId: 42 },
      // Identity only. `storedPages` must never join this list — it is
      // decremented mid-print and a cached copy would be wrong within seconds.
      select: { id: true, connectedUserId: true, state: true },
    });
  });

  it('scopes the device to that printer, so a forged id cannot cross accounts', async () => {
    await service.resolve(42, 'machine-a');

    // The composite key is the containment: the same reported id under a
    // different printer is a different row, which is what keeps cloned
    // /etc/machine-id images from colliding across shops.
    expect(device.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { printerId_deviceId: { printerId: 7, deviceId: 'machine-a' } },
        create: { printerId: 7, deviceId: 'machine-a' },
      }),
    );
  });

  it('registers an unseen device on first contact rather than refusing it', async () => {
    const result = await service.resolve(42, 'brand-new');

    expect(result).toEqual(expect.objectContaining({ deviceId: 'brand-new' }));
    // `update: {}` — first contact must not clobber anything, it only ensures
    // the row exists.
    expect(device.upsert.mock.calls[0][0].update).toEqual({});
  });

  it('refuses a user with no printer attached', async () => {
    printer.findUnique.mockResolvedValue(null);

    await expect(service.resolve(42, 'machine-a')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(device.upsert).not.toHaveBeenCalled();
  });

  it('refuses an empty device id instead of bucketing every such machine into one row', async () => {
    await expect(service.resolve(42, '   ')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(device.upsert).not.toHaveBeenCalled();
  });

  it('trims the reported id, so trailing whitespace is not a second machine', async () => {
    await service.resolve(42, ' machine-a\n');

    expect(device.upsert.mock.calls[0][0].where).toEqual({
      printerId_deviceId: { printerId: 7, deviceId: 'machine-a' },
    });
  });
});

import { Test, TestingModule } from '@nestjs/testing';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { PrinterStateService } from './printer-state.service';
import { PrismaService } from '../prisma/prisma.service';
import { CacheService } from '../lib/cache/cache.service';
import { fakeCacheService } from '../test/cache-test-double';
import { DeviceIdentityService } from './device-identity.service';
import { PrinterStateDto } from './dto/printer-state.dto';

describe('PrinterStateService', () => {
  let service: PrinterStateService;
  let prisma: any;
  let cache: ReturnType<typeof fakeCacheService>;
  let deviceIdentity: any;

  const build = async (state = 'ONLINE') => {
    prisma = {
      printer: { update: jest.fn().mockResolvedValue({ id: 5, state }) },
    };
    cache = fakeCacheService();
    deviceIdentity = {
      resolvePrinterIdentity: jest
        .fn()
        .mockResolvedValue({ id: 5, connectedUserId: 9, state }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PrinterStateService,
        { provide: PrismaService, useValue: prisma },
        { provide: CacheService, useValue: cache },
        { provide: DeviceIdentityService, useValue: deviceIdentity },
      ],
    }).compile();

    service = module.get(PrinterStateService);
  };

  it('drains the printer the device is speaking for', async () => {
    await build('ONLINE');

    await service.set(9, {
      device_id: 'dev-1',
      state: 'DRAINING',
      reason: 'PRINTER_UNREACHABLE',
    });

    expect(prisma.printer.update).toHaveBeenCalledWith({
      where: { id: 5 },
      data: { state: 'DRAINING' },
    });
  });

  /**
   * The half that is easy to leave out and breaks the feature silently.
   *
   * `resolvePrinterIdentity` caches `state` for 60s and the shop queue reads it
   * on every poll, so without this a machine that has just drained keeps being
   * offered work for up to a minute — which is exactly the window in which a
   * customer pays for a print that cannot come out.
   */
  it('retires the cached printer identity so the change takes effect now', async () => {
    await build('ONLINE');

    await service.set(9, { device_id: 'dev-1', state: 'DRAINING' });

    expect(cache.invalidate).toHaveBeenCalledWith('printer');
  });

  it('reopens the shop', async () => {
    await build('DRAINING');

    await service.set(9, { device_id: 'dev-1', state: 'ONLINE' });

    expect(prisma.printer.update).toHaveBeenCalledWith({
      where: { id: 5 },
      data: { state: 'ONLINE' },
    });
    expect(cache.invalidate).toHaveBeenCalledWith('printer');
  });

  /**
   * The client re-asserts its state after every restart, so a no-op write is
   * the common case rather than an anomaly. Skipping it also skips the cache
   * invalidation, which is the expensive half.
   */
  it('does nothing when the state already matches', async () => {
    await build('DRAINING');

    await service.set(9, { device_id: 'dev-1', state: 'DRAINING' });

    expect(prisma.printer.update).not.toHaveBeenCalled();
    expect(cache.invalidate).not.toHaveBeenCalled();
  });

  /**
   * A device may only speak about its own printer. The id comes from the
   * authenticated session; `device_id` is recorded and never used to select a
   * row.
   */
  it('resolves the printer from the session, not the body', async () => {
    await build('ONLINE');

    await service.set(9, { device_id: 'some-other-machine', state: 'DRAINING' });

    expect(deviceIdentity.resolvePrinterIdentity).toHaveBeenCalledWith(9);
  });
});

describe('PrinterStateDto', () => {
  const check = (payload: any) =>
    validate(plainToInstance(PrinterStateDto, payload));

  it('accepts ONLINE and DRAINING', async () => {
    for (const state of ['ONLINE', 'DRAINING']) {
      expect(await check({ device_id: 'dev-1', state })).toHaveLength(0);
    }
  });

  /**
   * The policy, enforced where it cannot be forgotten.
   *
   * OFFLINE withholds the already-paid queue from the machine, and
   * `PrintOrderService.cancel` refuses any order carrying a SUCCESS payment —
   * so an order stranded that way can be neither printed nor refunded. A
   * machine that has decided by itself that it is broken must never be able to
   * do that to a customer; that decision stays human, through the route that
   * requires a permission.
   */
  it('refuses OFFLINE', async () => {
    const errors = await check({ device_id: 'dev-1', state: 'OFFLINE' });

    expect(errors).not.toHaveLength(0);
    expect(errors[0].property).toBe('state');
  });

  it('refuses an unknown state', async () => {
    expect(
      await check({ device_id: 'dev-1', state: 'ON_FIRE' }),
    ).not.toHaveLength(0);
  });

  it('requires a device id', async () => {
    expect(await check({ state: 'ONLINE' })).not.toHaveLength(0);
  });
});

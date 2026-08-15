import { CheckInService } from './check-in.service';
import { CheckInDto } from './dto/check-in.dto';
import { PIN_HALT_THRESHOLD } from './manifest.constants';
import { fakeCacheService } from '../test/cache-test-double';

/**
 * The check-in decision, which is the part of this system that can brick a
 * fleet. Every test here is a case where answering "update" would be wrong.
 */
describe('CheckInService', () => {
  const ARCH = 'linux-arm64';

  const artifacts = (version: string, arch = ARCH) => [
    {
      component: 'client',
      arch,
      sha256: 'a'.repeat(64),
      size: BigInt(1024),
      storageKey: `releases/${version}/printo-client`,
    },
    {
      component: 'updater',
      arch,
      sha256: 'b'.repeat(64),
      size: BigInt(2048),
      storageKey: `releases/${version}/printo-updater`,
    },
  ];

  const release = (over: Record<string, unknown> = {}) => ({
    version: 'v2.0.0',
    channel: 'stable',
    rolloutPercent: 100,
    deviceAllowlist: [] as string[],
    releasedAt: new Date('2026-08-01T00:00:00Z'),
    sigAlg: 'ed25519',
    sigKeyId: 'printo-release-2026',
    sigValue: 'c2ln',
    artifacts: artifacts('v2.0.0'),
    signatures: [] as Record<string, unknown>[],
    ...over,
  });

  const dto = (over: Partial<CheckInDto> = {}): CheckInDto =>
    ({
      device_id: 'machine-a',
      arch: ARCH,
      channel: 'stable',
      client_version: 'v1.0.0',
      updater_version: 'v1.0.0',
      client_state: 'idle',
      installed_versions: ['v1.0.0'],
      pending_confirm: false,
      ...over,
    }) as CheckInDto;

  let prisma: any;
  let identity: any;
  let r2: any;
  let cache: ReturnType<typeof fakeCacheService>;
  let service: CheckInService;
  let deviceRow: any;

  beforeEach(() => {
    deviceRow = {
      id: 1,
      printerId: 7,
      deviceId: 'machine-a',
      arch: ARCH,
      channel: 'stable',
      held: false,
      installedVersions: ['v1.0.0'],
      pinnedVersion: null,
    };

    prisma = {
      device: {
        update: jest.fn(async () => deviceRow),
        findMany: jest.fn(async () => []),
      },
      release: {
        findMany: jest.fn(async () => [release()]),
        findUnique: jest.fn(async () => null),
        update: jest.fn(async () => ({})),
      },
      fleetControl: {
        findUnique: jest.fn(async () => ({
          killSwitch: false,
          minSupportedClient: null,
          checkIntervalS: 900,
          rollbackTo: null,
          windowTz: null,
          windowStart: null,
          windowEnd: null,
          windowRequireIdle: true,
        })),
      },
    };
    identity = { resolve: jest.fn(async () => deviceRow) };
    r2 = {
      getSignedDownloadUrl: jest.fn(
        async (key: string) => `https://cdn.invalid/${key}?sig=x`,
      ),
    };

    cache = fakeCacheService();
    service = new CheckInService(prisma, identity, r2, cache as any);
  });

  describe('the manifest shape the device can actually parse', () => {
    it('always sends server_time, the only guard for a machine with no RTC', async () => {
      const manifest = await service.checkIn(1, dto());

      expect(manifest.server_time).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(Number.isNaN(Date.parse(manifest.server_time))).toBe(false);
    });

    it('sends min_supported_client as a string, never null', async () => {
      // Go unmarshals this into a `string`; a JSON null fails the whole
      // check-in and the device silently stops updating.
      const manifest = await service.checkIn(1, dto());
      expect(manifest.min_supported_client).toBe('');
      expect(typeof manifest.min_supported_client).toBe('string');
    });

    it('sends artifact sizes as numbers, not BigInt', async () => {
      const manifest = await service.checkIn(1, dto());

      expect(typeof manifest.target!.artifacts.client.size).toBe('number');
      // The real failure this prevents: JSON.stringify throws on a BigInt, so
      // the response would 500 rather than serialise wrongly.
      expect(() => JSON.stringify(manifest)).not.toThrow();
    });

    it('offers both components, since the device rejects a half-populated pair', async () => {
      const manifest = await service.checkIn(1, dto());

      expect(Object.keys(manifest.target!.artifacts).sort()).toEqual([
        'client',
        'updater',
      ]);
    });

    it('passes the signature through verbatim rather than computing one', async () => {
      const manifest = await service.checkIn(1, dto());

      expect(manifest.target!.signature).toEqual({
        alg: 'ed25519',
        key_id: 'printo-release-2026',
        value: 'c2ln',
      });
    });

    it('serves the signature for the requesting architecture', async () => {
      // A device rebuilds the signed string from the two artifacts it is
      // handed, so only its own arch's signature can ever verify. Handing it
      // another arch's is the bug this replaced, in a new costume.
      prisma.release.findMany.mockResolvedValue([
        release({
          signatures: [
            { arch: 'linux-amd64', alg: 'ed25519', keyId: 'k1', value: 'amd' },
            { arch: ARCH, alg: 'ed25519', keyId: 'k1', value: 'mine' },
          ],
        }),
      ]);

      const manifest = await service.checkIn(1, dto());

      expect(manifest.target!.signature).toEqual({
        alg: 'ed25519',
        key_id: 'k1',
        value: 'mine',
      });
    });

    it('falls back to the release-wide signature for older releases', async () => {
      // Releases registered before signatures became per-arch carry only the
      // old one. It cannot verify — it never could — but serving nothing
      // instead would turn a warning into a refusal on any device already
      // running with PRINTO_REQUIRE_SIGNATURE=1.
      const manifest = await service.checkIn(1, dto());

      expect(manifest.target!.signature).toEqual({
        alg: 'ed25519',
        key_id: 'printo-release-2026',
        value: 'c2ln',
      });
    });

    it('serves no signature when a release has none at all', async () => {
      prisma.release.findMany.mockResolvedValue([
        release({ sigAlg: null, sigKeyId: null, sigValue: null }),
      ]);

      const manifest = await service.checkIn(1, dto());

      expect(manifest.target!.signature).toBeNull();
    });
  });

  describe('refusals', () => {
    it('offers nothing while the device has an unconfirmed version', async () => {
      // Chaining an update onto an unproven base destroys the only version the
      // device could roll back to — one bad release becomes a dead machine.
      const manifest = await service.checkIn(1, dto({ pending_confirm: true }));

      expect(manifest.action).toBe('none');
      expect(manifest.target).toBeNull();
    });

    it('offers nothing when the kill switch is set, and says so', async () => {
      prisma.fleetControl.findUnique.mockResolvedValue({
        killSwitch: true,
        minSupportedClient: null,
        checkIntervalS: 900,
        rollbackTo: null,
        windowTz: null,
        windowStart: null,
        windowEnd: null,
        windowRequireIdle: true,
      });

      const manifest = await service.checkIn(1, dto());

      expect(manifest.kill_switch).toBe(true);
      expect(manifest.action).toBe('none');
    });

    // The fallback is a correctness backstop, not a value: a check-in against
    // an unseeded database must answer "nothing to do" rather than 500, and it
    // must keep doing so with the cache in the path.
    it('still answers a manifest when the control row has never been seeded', async () => {
      prisma.fleetControl.findUnique.mockResolvedValue(null);

      const manifest = await service.checkIn(1, dto());

      // The literal defaults, not a 500 — the device still gets a manifest it
      // can parse and a poll interval to sleep for.
      expect(manifest.kill_switch).toBe(false);
      expect(manifest.check_interval_s).toBe(900);
      expect(manifest.min_supported_client).toBe('');
      expect(manifest.update_window).toBeNull();
    });

    it('holds a quarantined device rather than telling it it is up to date', async () => {
      deviceRow.held = true;

      const manifest = await service.checkIn(1, dto());

      expect(manifest.action).toBe('hold');
      expect(manifest.target).toBeNull();
    });

    it('does not re-offer the version the device is already running', async () => {
      const manifest = await service.checkIn(
        1,
        dto({ client_version: 'v2.0.0' }),
      );

      expect(manifest.action).toBe('none');
    });

    it('does not offer a version this device has pinned itself off', async () => {
      deviceRow.pinnedVersion = 'v2.0.0';

      const manifest = await service.checkIn(
        1,
        dto({ pin: { blocked_version: 'v2.0.0', reason: 'crash_loop' } }),
      );

      expect(manifest.action).toBe('none');
    });

    it('never serves the parking channel', async () => {
      const manifest = await service.checkIn(1, dto({ channel: 'none' }));

      expect(manifest.action).toBe('none');
      expect(prisma.release.findMany).not.toHaveBeenCalled();
    });

    it('offers nothing when the release has no artifacts for the device arch', async () => {
      prisma.release.findMany.mockResolvedValue([
        release({ artifacts: artifacts('v2.0.0', 'darwin-arm64') }),
      ]);

      const manifest = await service.checkIn(1, dto());

      expect(manifest.action).toBe('none');
      expect(r2.getSignedDownloadUrl).not.toHaveBeenCalled();
    });

    it('offers nothing when only one of the two components exists for the arch', async () => {
      prisma.release.findMany.mockResolvedValue([
        release({ artifacts: [artifacts('v2.0.0')[0]] }),
      ]);

      const manifest = await service.checkIn(1, dto());

      expect(manifest.action).toBe('none');
    });

    it('answers rather than throwing when the control row was never seeded', async () => {
      // A backend problem must not be able to stop a machine printing, and a
      // 500 here is a check-in failure the device backs off from.
      prisma.fleetControl.findUnique.mockResolvedValue(null);

      const manifest = await service.checkIn(1, dto());

      expect(manifest.check_interval_s).toBe(900);
    });
  });

  describe('release caching', () => {
    it('caches the latest release per channel', async () => {
      await service.checkIn(1, dto());

      expect(cache.wrap).toHaveBeenCalledWith(
        { ns: 'release', id: 'latest:stable' },
        120,
        expect.any(Function),
      );
    });

    /**
     * The trap this guards. `ReleaseArtifact.size` is a bigint and
     * JSON.stringify throws on one — inside `wrap`, where it is caught and
     * falls through to the loader. The request still succeeds, so nothing
     * looks broken while the cache silently never populates and every
     * check-in pays for a failed Redis round trip on top of the query.
     */
    it('caches a JSON-safe projection, never the raw row', async () => {
      await service.checkIn(1, dto());

      const loader = cache.wrap.mock.calls.find(
        ([key]: any) => key.ns === 'release',
      )![2] as () => Promise<unknown>;

      const view: any = await loader();

      expect(() => JSON.stringify(view)).not.toThrow();
      expect(typeof view.artifacts[0].size).toBe('number');
      expect(typeof view.releasedAt).toBe('string');
    });
  });

  // FleetControl is one global row read by every device on every check-in, and
  // it has no HTTP writer to invalidate on — so the TTL is the whole mechanism
  // and the read has to actually go through the cache to be worth anything.
  describe('fleet control caching', () => {
    it('reads the control row through the cache, not straight from Prisma', async () => {
      await service.checkIn(1, dto());

      expect(cache.wrap).toHaveBeenCalledWith(
        { ns: 'fleet', id: 'control' },
        30,
        expect.any(Function),
      );
    });
  });

  describe('rollout bucketing', () => {
    const atPercent = async (deviceId: string, rolloutPercent: number) => {
      deviceRow.deviceId = deviceId;
      prisma.release.findMany.mockResolvedValue([release({ rolloutPercent })]);
      const manifest = await service.checkIn(1, dto({ device_id: deviceId }));
      return manifest.action === 'update';
    };

    it('excludes everyone at 0% and includes everyone at 100%', async () => {
      expect(await atPercent('machine-a', 0)).toBe(false);
      expect(await atPercent('machine-a', 100)).toBe(true);
    });

    it('is deterministic for a given device and version', async () => {
      const first = await atPercent('machine-x', 50);
      const second = await atPercent('machine-x', 50);
      expect(first).toBe(second);
    });

    /**
     * The property that makes raising a rollout safe: a device already exposed
     * at 10% must still be exposed at 50%. If the bucketing reshuffled, raising
     * the number would pull machines *out* of a rollout they had already
     * completed, and the percentage would stop meaning anything.
     */
    it('only ever adds devices as the percentage rises', async () => {
      const ids = Array.from({ length: 40 }, (_, i) => `machine-${i}`);
      const included = new Set<string>();

      for (const percent of [10, 25, 50, 75, 100]) {
        for (const id of ids) {
          const isIn = await atPercent(id, percent);
          if (isIn) included.add(id);
          else expect(included.has(id)).toBe(false);
        }
      }
      expect(included.size).toBe(ids.length);
    });

    it('serves a device on the allowlist regardless of the percentage', async () => {
      prisma.release.findMany.mockResolvedValue([
        release({ rolloutPercent: 0, deviceAllowlist: ['machine-a'] }),
      ]);

      const manifest = await service.checkIn(1, dto());

      expect(manifest.action).toBe('update');
    });
  });

  describe('circuit breaker', () => {
    const pinned = { blocked_version: 'v2.0.0', reason: 'crash_loop' };

    beforeEach(() => {
      prisma.release.findUnique.mockResolvedValue({
        version: 'v2.0.0',
        channel: 'stable',
      });
    });

    it('leaves the rollout alone below the threshold', async () => {
      prisma.device.findMany.mockResolvedValue(
        Array.from({ length: PIN_HALT_THRESHOLD - 1 }, (_, i) => ({ id: i })),
      );

      await service.checkIn(1, dto({ pin: pinned }));

      expect(prisma.release.update).not.toHaveBeenCalled();
    });

    it('parks the channel once enough distinct devices pin the same version', async () => {
      prisma.device.findMany.mockResolvedValue(
        Array.from({ length: PIN_HALT_THRESHOLD }, (_, i) => ({ id: i })),
      );

      await service.checkIn(1, dto({ pin: pinned }));

      expect(prisma.release.update).toHaveBeenCalledWith({
        where: { version: 'v2.0.0' },
        data: { channel: 'none', rolloutPercent: 0 },
      });
    });

    /**
     * The invalidation that forces the release cache into Redis rather than
     * process memory: the channel is parked from inside a check-in request, on
     * whichever instance that device reached. Every other instance has to stop
     * offering the version at once, or the halt covers only part of the fleet
     * — which is the exact failure the breaker exists to prevent.
     */
    it('retires the release cache fleet-wide when it parks a channel', async () => {
      prisma.device.findMany.mockResolvedValue(
        Array.from({ length: PIN_HALT_THRESHOLD }, (_, i) => ({ id: i })),
      );

      await service.checkIn(1, dto({ pin: pinned }));

      expect(cache.invalidate).toHaveBeenCalledWith('release');
    });

    it('does not retire the release cache when the threshold is not met', async () => {
      await service.checkIn(1, dto({ pin: pinned }));

      expect(cache.invalidate).not.toHaveBeenCalled();
    });

    it('counts distinct devices, not repeated reports from one machine', async () => {
      await service.checkIn(1, dto({ pin: pinned }));

      // The query is over devices carrying the pin, deduplicated by row — a
      // single machine crash-looping ten times is one row, not ten.
      expect(prisma.device.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { pinnedVersion: 'v2.0.0' },
          select: { id: true },
        }),
      );
    });

    it('does nothing for a version that is already parked', async () => {
      prisma.release.findUnique.mockResolvedValue({
        version: 'v2.0.0',
        channel: 'none',
      });

      await service.checkIn(1, dto({ pin: pinned }));

      expect(prisma.device.findMany).not.toHaveBeenCalled();
    });
  });

  describe('rollback', () => {
    const withRollback = (rollbackTo: string | null) =>
      prisma.fleetControl.findUnique.mockResolvedValue({
        killSwitch: false,
        minSupportedClient: null,
        checkIntervalS: 900,
        rollbackTo,
        windowTz: null,
        windowStart: null,
        windowEnd: null,
        windowRequireIdle: true,
      });

    it('sends a device back to a version it already has on disk', async () => {
      withRollback('v1.0.0');
      prisma.release.findUnique.mockResolvedValue(
        release({ version: 'v1.0.0', artifacts: artifacts('v1.0.0') }),
      );

      const manifest = await service.checkIn(1, dto());

      expect(manifest.action).toBe('rollback');
      expect(manifest.target!.version).toBe('v1.0.0');
    });

    it('offers nothing to a device that never installed the rollback target', async () => {
      // Sending it to fetch an old build is a download, not an undo, and
      // defeats the point of keeping versions on disk.
      withRollback('v0.9.0');

      const manifest = await service.checkIn(1, dto());

      expect(manifest.action).toBe('none');
    });

    it('wins over whatever the channel would otherwise offer', async () => {
      withRollback('v1.0.0');
      prisma.release.findUnique.mockResolvedValue(
        release({ version: 'v1.0.0', artifacts: artifacts('v1.0.0') }),
      );

      const manifest = await service.checkIn(1, dto());

      expect(manifest.action).toBe('rollback');
      expect(prisma.release.findMany).not.toHaveBeenCalled();
    });

    it('rolls back even a device that is mid-confirmation', async () => {
      // The `pending_confirm` gate exists to stop *forward* chaining. Refusing
      // to roll back an unconfirmed device would strand exactly the machines
      // the undo button is for.
      withRollback('v1.0.0');
      prisma.release.findUnique.mockResolvedValue(
        release({ version: 'v1.0.0', artifacts: artifacts('v1.0.0') }),
      );

      const manifest = await service.checkIn(1, dto({ pending_confirm: true }));

      expect(manifest.action).toBe('rollback');
    });
  });

  describe('fleet inventory', () => {
    it('records what the device reports on every check-in, update or not', async () => {
      await service.checkIn(1, dto({ client_state: 'busy', uptime_s: 88123 }));

      expect(prisma.device.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 1 },
          data: expect.objectContaining({
            clientVersion: 'v1.0.0',
            clientState: 'busy',
            uptimeS: 88123,
            lastCheckInAt: expect.any(Date),
          }),
        }),
      );
    });

    it('stores disk free space as a BigInt', async () => {
      await service.checkIn(1, dto({ disk_free_bytes: 4102340608 }));

      const data = prisma.device.update.mock.calls[0][0].data;
      expect(data.diskFreeBytes).toBe(BigInt(4102340608));
    });

    it('clears a pin the device has stopped reporting', async () => {
      await service.checkIn(1, dto());

      const data = prisma.device.update.mock.calls[0][0].data;
      expect(data.pinnedVersion).toBeNull();
      expect(data.pinReason).toBeNull();
    });
  });

  it('mints artifact URLs with the longer release TTL, not the document one', async () => {
    await service.checkIn(1, dto());

    for (const call of r2.getSignedDownloadUrl.mock.calls) {
      expect(call[1]).toBe(900);
      expect(call[0]).toMatch(/^releases\//);
    }
  });
});

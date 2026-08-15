import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { ReleaseService } from './release.service';
import { fakeCacheService } from '../test/cache-test-double';
import { RegisterReleaseDto } from './dto/register-release.dto';

describe('ReleaseService', () => {
  const artifact = (
    over: Partial<RegisterReleaseDto['artifacts'][0]> = {},
  ) => ({
    component: 'client',
    arch: 'linux-arm64',
    sha256: 'a'.repeat(64),
    size: 1024,
    storage_key: 'releases/v2.0.0/printo-client',
    ...over,
  });

  const dto = (over: Partial<RegisterReleaseDto> = {}): RegisterReleaseDto =>
    ({
      version: 'v2.0.0',
      git_sha: 'abc123',
      artifacts: [
        artifact(),
        artifact({
          component: 'updater',
          sha256: 'b'.repeat(64),
          storage_key: 'releases/v2.0.0/printo-updater',
        }),
      ],
      signature: { alg: 'ed25519', key_id: 'k1', value: 'c2ln' },
      ...over,
    }) as RegisterReleaseDto;

  let prisma: any;
  let cache: ReturnType<typeof fakeCacheService>;
  let service: ReleaseService;

  beforeEach(() => {
    prisma = {
      release: {
        findUnique: jest.fn(async () => null),
        create: jest.fn(async (args: any) => ({
          version: args.data.version,
          channel: args.data.channel,
        })),
        update: jest.fn(async (args: any) => ({
          version: 'v2.0.0',
          channel: 'stable',
          rolloutPercent: 10,
          deviceAllowlist: [],
          ...args.data,
        })),
      },
    };
    cache = fakeCacheService();
    service = new ReleaseService(prisma, cache as any);
  });

  describe('registration', () => {
    it('parks every new release in "none", whatever the body asked for', async () => {
      // CI must not be able to ship to the fleet. Honouring `channel` here
      // would make every green build a deploy.
      const result = await service.register(dto({ channel: 'stable' }));

      expect(result.channel).toBe('none');
      expect(prisma.release.create.mock.calls[0][0].data.channel).toBe('none');
      expect(prisma.release.create.mock.calls[0][0].data.rolloutPercent).toBe(
        0,
      );
    });

    it('stores the signature verbatim without verifying it', async () => {
      await service.register(dto());

      const data = prisma.release.create.mock.calls[0][0].data;
      expect(data.sigAlg).toBe('ed25519');
      expect(data.sigValue).toBe('c2ln');
    });

    it('accepts a release with no signature yet', async () => {
      // The field ships before enforcement does, so an unsigned release must
      // register rather than block the rollout of signing itself.
      await expect(
        service.register(dto({ signature: undefined })),
      ).resolves.toEqual(expect.objectContaining({ created: true }));
    });

    it('stores one signature per architecture', async () => {
      // Per-arch is the only shape a device can verify: it rebuilds the signed
      // string from the two artifacts it is served, so a signature covering
      // every architecture at once verifies on none of them.
      await service.register(
        dto({
          signatures: [
            { arch: 'linux-arm64', alg: 'ed25519', key_id: 'k1', value: 'c2ln' },
          ],
        } as Partial<RegisterReleaseDto>),
      );

      const created =
        prisma.release.create.mock.calls[0][0].data.signatures.create;
      expect(created).toEqual([
        { arch: 'linux-arm64', alg: 'ed25519', keyId: 'k1', value: 'c2ln' },
      ]);
    });

    it('refuses a signature for an architecture the release does not ship', async () => {
      // Otherwise the release looks signed in the fleet view while the devices
      // on that arch are served nothing.
      await expect(
        service.register(
          dto({
            signatures: [
              { arch: 'linux-386', alg: 'ed25519', key_id: 'k1', value: 'c2ln' },
            ],
          } as Partial<RegisterReleaseDto>),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('refuses two signatures for the same architecture', async () => {
      await expect(
        service.register(
          dto({
            signatures: [
              { arch: 'linux-arm64', alg: 'ed25519', key_id: 'k1', value: 'a' },
              { arch: 'linux-arm64', alg: 'ed25519', key_id: 'k1', value: 'b' },
            ],
          } as Partial<RegisterReleaseDto>),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('stores sizes as BigInt', async () => {
      await service.register(dto());

      const artifacts =
        prisma.release.create.mock.calls[0][0].data.artifacts.create;
      expect(artifacts[0].size).toBe(BigInt(1024));
    });
  });

  describe('immutability', () => {
    const existing = (over: Record<string, unknown> = {}) => ({
      version: 'v2.0.0',
      channel: 'stable',
      artifacts: [
        {
          component: 'client',
          arch: 'linux-arm64',
          sha256: 'a'.repeat(64),
          size: BigInt(1024),
        },
        {
          component: 'updater',
          arch: 'linux-arm64',
          sha256: 'b'.repeat(64),
          size: BigInt(1024),
        },
      ],
      signatures: [],
      ...over,
    });

    it('rejects a re-registration with different signatures', async () => {
      // A release is its bytes *and* what vouches for them. Letting the
      // signatures change while the digests match would be a way to re-attest
      // an existing build.
      prisma.release.findUnique.mockResolvedValue(
        existing({
          signatures: [
            { arch: 'linux-arm64', alg: 'ed25519', keyId: 'k1', value: 'old' },
          ],
        }),
      );

      await expect(
        service.register(
          dto({
            signatures: [
              {
                arch: 'linux-arm64',
                alg: 'ed25519',
                key_id: 'k1',
                value: 'new',
              },
            ],
          } as Partial<RegisterReleaseDto>),
        ),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(prisma.release.create).not.toHaveBeenCalled();
    });

    it('accepts an identical re-registration, signatures included', async () => {
      // CI reruns happen, and failing them teaches people to force.
      prisma.release.findUnique.mockResolvedValue(
        existing({
          signatures: [
            { arch: 'linux-arm64', alg: 'ed25519', keyId: 'k1', value: 'c2ln' },
          ],
        }),
      );

      await expect(
        service.register(
          dto({
            signatures: [
              {
                arch: 'linux-arm64',
                alg: 'ed25519',
                key_id: 'k1',
                value: 'c2ln',
              },
            ],
          } as Partial<RegisterReleaseDto>),
        ),
      ).resolves.toEqual(expect.objectContaining({ created: false }));
    });

    it('rejects a re-registration with different digests', async () => {
      // Two devices reporting the "same" version while running different code
      // makes every subsequent bug report meaningless.
      prisma.release.findUnique.mockResolvedValue(existing());

      await expect(
        service.register(
          dto({
            artifacts: [
              artifact({ sha256: 'c'.repeat(64) }),
              artifact({
                component: 'updater',
                sha256: 'b'.repeat(64),
                storage_key: 'releases/v2.0.0/printo-updater',
              }),
            ],
          }),
        ),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(prisma.release.create).not.toHaveBeenCalled();
    });

    it('rejects a re-registration with a different size but the same digest', async () => {
      prisma.release.findUnique.mockResolvedValue(existing());

      await expect(
        service.register(
          dto({
            artifacts: [
              artifact({ size: 2048 }),
              artifact({
                component: 'updater',
                sha256: 'b'.repeat(64),
                storage_key: 'releases/v2.0.0/printo-updater',
              }),
            ],
          }),
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('rejects a re-registration that adds an artifact', async () => {
      prisma.release.findUnique.mockResolvedValue(existing());

      await expect(
        service.register(
          dto({
            artifacts: [
              artifact(),
              artifact({
                component: 'updater',
                sha256: 'b'.repeat(64),
                storage_key: 'releases/v2.0.0/printo-updater',
              }),
              artifact({ arch: 'linux-amd64' }),
              artifact({
                component: 'updater',
                arch: 'linux-amd64',
                sha256: 'b'.repeat(64),
                storage_key: 'releases/v2.0.0/printo-updater-amd64',
              }),
            ],
          }),
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('accepts an identical re-registration without creating a second row', async () => {
      // CI reruns happen. Failing them teaches people to reach for --force.
      prisma.release.findUnique.mockResolvedValue(existing());

      const result = await service.register(
        dto({
          artifacts: [
            artifact(),
            artifact({
              component: 'updater',
              sha256: 'b'.repeat(64),
              storage_key: 'releases/v2.0.0/printo-updater',
            }),
          ],
        }),
      );

      expect(result.created).toBe(false);
      expect(prisma.release.create).not.toHaveBeenCalled();
    });

    it('does not let a promoted release be reset to "none" by re-registering', async () => {
      prisma.release.findUnique.mockResolvedValue(
        existing({ channel: 'stable' }),
      );

      const result = await service.register(
        dto({
          artifacts: [
            artifact(),
            artifact({
              component: 'updater',
              sha256: 'b'.repeat(64),
              storage_key: 'releases/v2.0.0/printo-updater',
            }),
          ],
        }),
      );

      expect(result.channel).toBe('stable');
    });
  });

  describe('artifact completeness', () => {
    it('rejects an arch missing the updater', async () => {
      // The device fails validation on a half-populated pair, so a client-only
      // release would register cleanly, promote cleanly, and then be silently
      // ignored by every machine.
      await expect(
        service.register(dto({ artifacts: [artifact()] })),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects an arch missing the client', async () => {
      await expect(
        service.register(
          dto({ artifacts: [artifact({ component: 'updater' })] }),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects a second arch that is only half present', async () => {
      await expect(
        service.register(
          dto({
            artifacts: [
              artifact(),
              artifact({ component: 'updater' }),
              artifact({ arch: 'linux-amd64' }),
            ],
          }),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects a duplicated component for one arch', async () => {
      await expect(
        service.register(dto({ artifacts: [artifact(), artifact()] })),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('accepts multiple complete architectures', async () => {
      await expect(
        service.register(
          dto({
            artifacts: [
              artifact(),
              artifact({ component: 'updater' }),
              artifact({ arch: 'linux-amd64' }),
              artifact({ component: 'updater', arch: 'linux-amd64' }),
            ],
          }),
        ),
      ).resolves.toEqual(expect.objectContaining({ created: true }));
    });
  });

  /**
   * The genuinely dangerous thing about this route: it takes an object key and
   * the check-in path later presigns a download for it. Unscoped, a valid CI
   * token could mint a URL for any object in the bucket — including every
   * customer's uploaded documents.
   */
  describe('storage key scoping', () => {
    it('refuses a key outside the releases prefix', async () => {
      await expect(
        service.register(
          dto({
            artifacts: [
              artifact({ storage_key: 'uploads/customer-invoice.pdf' }),
              artifact({ component: 'updater' }),
            ],
          }),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('refuses a traversal out of the prefix', async () => {
      await expect(
        service.register(
          dto({
            artifacts: [
              artifact({ storage_key: 'releases/../uploads/secret.pdf' }),
              artifact({ component: 'updater' }),
            ],
          }),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('refuses a prefix that merely starts with the same letters', async () => {
      await expect(
        service.register(
          dto({
            artifacts: [
              artifact({ storage_key: 'releases-private/leak' }),
              artifact({ component: 'updater' }),
            ],
          }),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('promotion', () => {
    beforeEach(() => {
      prisma.release.findUnique.mockResolvedValue({ version: 'v2.0.0' });
    });

    it('updates only the fields present in the body', async () => {
      await service.promote('v2.0.0', { rollout_percent: 10 });

      expect(prisma.release.update.mock.calls[0][0].data).toEqual({
        rolloutPercent: 10,
      });
    });

    it('can park a release back to "none" without touching the rollout', async () => {
      await service.promote('v2.0.0', { channel: 'none' });

      expect(prisma.release.update.mock.calls[0][0].data).toEqual({
        channel: 'none',
      });
    });

    it('can set an empty allowlist, which is different from omitting it', async () => {
      await service.promote('v2.0.0', { device_allowlist: [] });

      expect(prisma.release.update.mock.calls[0][0].data).toEqual({
        deviceAllowlist: [],
      });
    });

    it('404s for a version that was never registered', async () => {
      prisma.release.findUnique.mockResolvedValue(null);

      await expect(
        service.promote('v9.9.9', { channel: 'stable' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.release.update).not.toHaveBeenCalled();
    });
  });

  describe('listing', () => {
    const row = (over: any = {}) => ({
      version: 'v2.0.0',
      gitSha: 'abc123',
      channel: 'stable',
      rolloutPercent: 10,
      deviceAllowlist: ['machine-a'],
      releasedAt: new Date('2026-01-02T03:04:05Z'),
      artifacts: [
        {
          component: 'client',
          arch: 'linux-arm64',
          sha256: 'a'.repeat(64),
          size: BigInt(1024),
        },
      ],
      signatures: [{ arch: 'linux-arm64' }],
      ...over,
    });

    beforeEach(() => {
      prisma.release.findMany = jest.fn(async () => [row()]);
      prisma.release.count = jest.fn(async () => 1);
    });

    it('converts the BigInt artifact size, which JSON cannot serialise', async () => {
      // Not cosmetic: JSON.stringify throws on a BigInt rather than rounding
      // it, so leaving this raw turns the whole list into a 500.
      const result = await service.findAll({ page: 1, limit: 10 });

      expect(result.data[0].artifacts[0].size).toBe(1024);
      expect(typeof result.data[0].artifacts[0].size).toBe('number');
      expect(() => JSON.stringify(result)).not.toThrow();
    });

    it('orders by releasedAt desc, the same order check-in picks candidates in', async () => {
      // CheckInService.pickCandidate takes the newest release in a channel and
      // ignores every older one, so a list in any other order would show a row
      // as configurable that can never take effect.
      await service.findAll({ page: 1, limit: 10 });

      expect(prisma.release.findMany.mock.calls[0][0].orderBy).toEqual({
        releasedAt: 'desc',
      });
    });

    it('reports what each release is currently set to', async () => {
      const result = await service.findAll({ page: 1, limit: 10 });

      expect(result.data[0]).toEqual(
        expect.objectContaining({
          version: 'v2.0.0',
          channel: 'stable',
          rolloutPercent: 10,
          deviceAllowlist: ['machine-a'],
          signedArches: ['linux-arm64'],
        }),
      );
    });

    it('paginates with the same meta shape as every other list endpoint', async () => {
      prisma.release.count.mockResolvedValue(25);

      const result = await service.findAll({ page: 2, limit: 10 });

      expect(prisma.release.findMany.mock.calls[0][0]).toEqual(
        expect.objectContaining({ skip: 10, take: 10 }),
      );
      expect(result.meta).toEqual({
        total: 25,
        page: 2,
        limit: 10,
        lastPage: 3,
      });
    });
  });
});

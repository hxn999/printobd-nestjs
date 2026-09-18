import { Test, TestingModule } from '@nestjs/testing';
import { UnauthorizedException } from '@nestjs/common';
import { RefreshTokenService, ROTATION_GRACE_MS } from './refreshToken.service';
import { PrismaService } from '../prisma/prisma.service';

jest.mock('bcrypt', () => ({
  compare: jest.fn(),
  hash: jest.fn(),
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const bcrypt = require('bcrypt') as { compare: jest.Mock; hash: jest.Mock };

describe('RefreshTokenService', () => {
  let service: RefreshTokenService;

  const prisma = {
    refreshToken: {
      create: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      delete: jest.fn(),
      deleteMany: jest.fn(),
    },
  };

  const storedToken = {
    id: 417,
    userId: 417,
    tokenHash: 'stored-hash',
    revoked: false,
    expiresAt: new Date(Date.now() + 86_400_000),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    bcrypt.hash.mockResolvedValue('dummy-hash');

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RefreshTokenService,
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();

    service = module.get(RefreshTokenService);
  });

  describe('revokeByCookieValue', () => {
    it('revokes the session when the secret half matches the stored hash', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(storedToken);
      bcrypt.compare.mockResolvedValue(true);

      const revoked = await service.revokeByCookieValue('417.the-real-secret');

      expect(prisma.refreshToken.findUnique).toHaveBeenCalledWith({
        where: { id: 417 },
      });
      expect(bcrypt.compare).toHaveBeenCalledWith(
        'the-real-secret',
        'stored-hash',
      );
      // `expiresAt` travels with every revocation now: `validate` accepts a
      // revoked row while it is inside its rotation grace window, so a
      // revocation that set only `revoked` would leave the token working for
      // the rest of its 30 days.
      expect(prisma.refreshToken.update).toHaveBeenCalledWith({
        where: { id: 417 },
        data: { revoked: true, expiresAt: expect.any(Date) },
      });
      expect(revoked).toBe(true);
    });

    // The finding itself: `refresh_token=417.<anything>` used to end user
    // 417's session, so iterating the id space was mass session denial.
    it('does not revoke another user session on a forged secret half', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(storedToken);
      bcrypt.compare.mockResolvedValue(false);

      const revoked = await service.revokeByCookieValue('417.junk');

      expect(prisma.refreshToken.update).not.toHaveBeenCalled();
      expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
      expect(revoked).toBe(false);
    });

    it.each([
      ['no separator', '417'],
      ['empty secret half', '417.'],
      ['empty id half', '.secret'],
      ['non-numeric id', 'abc.secret'],
      ['empty cookie', ''],
      ['id beyond the safe integer range', '99999999999999999999.secret'],
    ])('writes nothing for a %s cookie', async (_label, cookie) => {
      prisma.refreshToken.findUnique.mockResolvedValue(storedToken);
      bcrypt.compare.mockResolvedValue(true);

      const revoked = await service.revokeByCookieValue(cookie);

      expect(prisma.refreshToken.findUnique).not.toHaveBeenCalled();
      expect(prisma.refreshToken.update).not.toHaveBeenCalled();
      expect(revoked).toBe(false);
    });

    it('still runs a comparison for an unknown id, so timing tells nothing', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(null);
      bcrypt.compare.mockResolvedValue(false);

      const revoked = await service.revokeByCookieValue('999999.secret');

      expect(bcrypt.compare).toHaveBeenCalledWith('secret', 'dummy-hash');
      expect(prisma.refreshToken.update).not.toHaveBeenCalled();
      expect(revoked).toBe(false);
    });
  });

  describe('validateAndRotate', () => {
    /** A successful rotation: row retired, replacement issued. */
    const armSuccess = () => {
      prisma.refreshToken.findUnique.mockResolvedValue(storedToken);
      bcrypt.compare.mockResolvedValue(true);
      prisma.refreshToken.updateMany.mockResolvedValue({ count: 1 });
      prisma.refreshToken.create.mockResolvedValue({ id: 900 });
    };

    it('retires the presented row and issues a new one', async () => {
      armSuccess();

      const result = await service.validateAndRotate('417.the-real-secret');

      expect(bcrypt.compare).toHaveBeenCalledWith(
        'the-real-secret',
        'stored-hash',
      );
      // Retired, not deleted: the row has to survive long enough to answer a
      // concurrent refresh that is still holding the same cookie.
      expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { id: 417, revoked: false },
        data: { revoked: true, expiresAt: expect.any(Date) },
      });
      expect(prisma.refreshToken.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ userId: storedToken.userId }),
        }),
      );
      // The new cookie must not be the old one — rotation that returns the
      // same value is not rotation.
      expect(result.cookieValue).toMatch(/^900\.[0-9a-f]{128}$/);
      expect(result.userId).toBe(storedToken.userId);
    });

    it('leaves the retired row usable for the length of the grace window', async () => {
      armSuccess();

      await service.validateAndRotate('417.the-real-secret');

      const { data } = prisma.refreshToken.updateMany.mock.calls[0][0];
      const grace = data.expiresAt.getTime() - Date.now();
      expect(grace).toBeGreaterThan(0);
      expect(grace).toBeLessThanOrEqual(ROTATION_GRACE_MS);
    });

    it('purges dead rows for the user when it issues a replacement', async () => {
      armSuccess();

      await service.validateAndRotate('417.the-real-secret');

      // Rows are no longer deleted on rotation, so something has to clear the
      // dead ones or the table grows by one per refresh forever.
      expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({
        where: {
          userId: storedToken.userId,
          expiresAt: { lt: expect.any(Date) },
        },
      });
    });

    it('still issues a token when the purge fails', async () => {
      armSuccess();
      prisma.refreshToken.deleteMany.mockRejectedValue(
        new Error('connection terminated'),
      );

      // Housekeeping must never cost the caller their session.
      await expect(
        service.validateAndRotate('417.the-real-secret'),
      ).resolves.toEqual(expect.objectContaining({ userId: 417 }));
    });

    it.each([
      ['no dot', 'nodot'],
      ['non-numeric id', 'abc.x'],
      ['empty secret half', '1.'],
      ['empty cookie', ''],
      ['id-only', '417'],
      ['leading-plus id', '+417.secret'],
      ['id with a trailing suffix', '417abc.secret'],
      ['id beyond the safe integer range', '99999999999999999999.secret'],
    ])(
      'rejects a %s cookie with a 401 before any database read',
      async (_label, cookie) => {
        await expect(service.validateAndRotate(cookie)).rejects.toThrow(
          UnauthorizedException,
        );
        // `parseInt('abc')` is NaN, and NaN reaching Prisma is a 500 out of an
        // attacker-controlled cookie where a 401 is the answer.
        expect(prisma.refreshToken.findUnique).not.toHaveBeenCalled();
      },
    );

    it('rejects an unknown token id', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(null);

      await expect(service.validateAndRotate('999.secret')).rejects.toThrow(
        new UnauthorizedException('Token invalid'),
      );
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    // Logout, password change, reset and deactivation all revoke by bringing
    // `expiresAt` forward as well, which is what this asserts: a revoked row
    // is dead because it is expired, not because of the flag. The flag alone
    // can no longer end a session — a rotated row carries it too.
    it('rejects a revoked token, so logout and password change actually end the session', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue({
        ...storedToken,
        revoked: true,
        expiresAt: new Date(Date.now() - 1),
      });
      bcrypt.compare.mockResolvedValue(true);

      await expect(
        service.validateAndRotate('417.the-real-secret'),
      ).rejects.toThrow(new UnauthorizedException('Token expired'));
      expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    // The bug this whole change exists for. A dashboard 401s on six panels at
    // once when the access token expires; all six refresh on the same cookie.
    // The loser used to be told `Token invalid`, which clients.md §3 defines
    // as "the session is genuinely over" — i.e. a forced re-login, once an
    // hour, for a session whose refresh token had 30 days left on it.
    it('accepts a token that was rotated moments ago, inside its grace window', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue({
        ...storedToken,
        revoked: true,
        expiresAt: new Date(Date.now() + ROTATION_GRACE_MS / 2),
      });
      bcrypt.compare.mockResolvedValue(true);
      // Already retired by the winner, so this update matches nothing.
      prisma.refreshToken.updateMany.mockResolvedValue({ count: 0 });
      prisma.refreshToken.create.mockResolvedValue({ id: 901 });

      const result = await service.validateAndRotate('417.the-real-secret');

      expect(result.cookieValue).toMatch(/^901\./);
      expect(result.userId).toBe(storedToken.userId);
    });

    it('does not mistake a concurrent refresh for token theft', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue({
        ...storedToken,
        revoked: true,
        expiresAt: new Date(Date.now() + ROTATION_GRACE_MS / 2),
      });
      bcrypt.compare.mockResolvedValue(true);
      prisma.refreshToken.updateMany.mockResolvedValue({ count: 0 });
      prisma.refreshToken.create.mockResolvedValue({ id: 901 });

      await service.validateAndRotate('417.the-real-secret');

      // The reuse wipe is for a wrong *secret*, never for a lost race — it
      // would end every session the user has on every crowded refresh.
      expect(prisma.refreshToken.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId: storedToken.userId } }),
      );
    });

    it('rejects an expired token', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue({
        ...storedToken,
        expiresAt: new Date(Date.now() - 1000),
      });
      bcrypt.compare.mockResolvedValue(true);

      await expect(
        service.validateAndRotate('417.the-real-secret'),
      ).rejects.toThrow(new UnauthorizedException('Token expired'));
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    // The reuse path: a real id with a wrong secret means either a forgery or
    // a stolen-and-already-rotated token. Both are answered by burning the
    // whole family, because we cannot tell which holder is the legitimate one.
    it('revokes every token for the user when the secret half does not match', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(storedToken);
      bcrypt.compare.mockResolvedValue(false);

      await expect(service.validateAndRotate('417.forged')).rejects.toThrow(
        UnauthorizedException,
      );

      expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { userId: storedToken.userId },
        data: { revoked: true, expiresAt: expect.any(Date) },
      });
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it('throws an HttpException on reuse, not a bare Error', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(storedToken);
      bcrypt.compare.mockResolvedValue(false);

      // A bare `Error` here became a 500 for any caller that did not happen
      // to rewrap it — a forged cookie must never be a server error.
      await expect(
        service.validateAndRotate('417.forged'),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    // Two tabs refreshing at once present the same cookie. Both must come away
    // with a working session — one of them retires the row, the other finds it
    // already retired and is issued a token anyway. Neither may crash out of
    // Prisma (a `delete` here used to throw P2025, i.e. a 500) and neither may
    // be told its session is over.
    it('lets both of two concurrent rotations succeed', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(storedToken);
      bcrypt.compare.mockResolvedValue(true);
      let nextId = 900;
      prisma.refreshToken.create.mockImplementation(async () => ({
        id: nextId++,
      }));

      // The row is retired once; the second updateMany matches nothing, which
      // is how Postgres reports the race.
      let remaining = 1;
      prisma.refreshToken.updateMany.mockImplementation(async () => {
        const count = remaining;
        remaining = 0;
        return { count };
      });

      const results = await Promise.allSettled([
        service.validateAndRotate('417.the-real-secret'),
        service.validateAndRotate('417.the-real-secret'),
      ]);

      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
      expect(prisma.refreshToken.create).toHaveBeenCalledTimes(2);
    });
  });

  describe('revokeAllForUser', () => {
    it('revokes by user id, covering every outstanding session', async () => {
      await service.revokeAllForUser(417);

      expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { userId: 417 },
        data: { revoked: true, expiresAt: expect.any(Date) },
      });
    });

    it('brings the expiry forward, so a revoked token cannot ride the grace window', async () => {
      await service.revokeAllForUser(417);

      const { data } = prisma.refreshToken.updateMany.mock.calls[0][0];
      expect(data.expiresAt.getTime()).toBeLessThanOrEqual(Date.now());
    });
  });
});

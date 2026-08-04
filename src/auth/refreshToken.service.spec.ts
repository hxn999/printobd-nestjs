import { Test, TestingModule } from '@nestjs/testing';
import { UnauthorizedException } from '@nestjs/common';
import { RefreshTokenService } from './refreshToken.service';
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
      expect(prisma.refreshToken.update).toHaveBeenCalledWith({
        where: { id: 417 },
        data: { revoked: true },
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
    /** A successful rotation: row consumed, replacement issued. */
    const armSuccess = () => {
      prisma.refreshToken.findUnique.mockResolvedValue(storedToken);
      bcrypt.compare.mockResolvedValue(true);
      prisma.refreshToken.deleteMany.mockResolvedValue({ count: 1 });
      prisma.refreshToken.create.mockResolvedValue({ id: 900 });
    };

    it('consumes the presented row and issues a new one', async () => {
      armSuccess();

      const result = await service.validateAndRotate('417.the-real-secret');

      expect(bcrypt.compare).toHaveBeenCalledWith(
        'the-real-secret',
        'stored-hash',
      );
      expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({
        where: { id: 417 },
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

    it('rejects a revoked token, so logout and password change actually end the session', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue({
        ...storedToken,
        revoked: true,
      });
      bcrypt.compare.mockResolvedValue(true);

      await expect(
        service.validateAndRotate('417.the-real-secret'),
      ).rejects.toThrow(new UnauthorizedException('Token invalid'));
      // Checked before the hash compare, so a revoked token is not even a
      // valid-secret oracle.
      expect(prisma.refreshToken.deleteMany).not.toHaveBeenCalled();
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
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
        data: { revoked: true },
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

    // Two tabs refreshing at once present the same cookie. Exactly one may
    // win; the loser must get a 401, not a P2025 crash out of Prisma.
    it('lets exactly one of two concurrent rotations succeed', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(storedToken);
      bcrypt.compare.mockResolvedValue(true);
      prisma.refreshToken.create.mockResolvedValue({ id: 900 });

      // The row is consumed once; the second deleteMany matches nothing,
      // which is how Postgres reports the race.
      let remaining = 1;
      prisma.refreshToken.deleteMany.mockImplementation(async () => {
        const count = remaining;
        remaining = 0;
        return { count };
      });

      const results = await Promise.allSettled([
        service.validateAndRotate('417.the-real-secret'),
        service.validateAndRotate('417.the-real-secret'),
      ]);

      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual(['fulfilled', 'rejected']);

      const loser = results.find((r) => r.status === 'rejected');
      expect(loser?.reason).toBeInstanceOf(UnauthorizedException);
      // Only the winner may mint a replacement — two would leave the loser
      // holding a token nothing ever consumes.
      expect(prisma.refreshToken.create).toHaveBeenCalledTimes(1);
    });
  });

  describe('revokeAllForUser', () => {
    it('revokes by user id, covering every outstanding session', async () => {
      await service.revokeAllForUser(417);

      expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { userId: 417 },
        data: { revoked: true },
      });
    });
  });
});

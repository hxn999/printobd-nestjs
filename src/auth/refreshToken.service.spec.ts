import { Test, TestingModule } from '@nestjs/testing';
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
});

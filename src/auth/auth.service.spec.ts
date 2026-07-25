import { Test, TestingModule } from '@nestjs/testing';
import { AuthService } from './auth.service';
import { JwtService } from '@nestjs/jwt';
import { RefreshTokenService } from './refreshToken.service';
import { ConfigService } from '@nestjs/config';
import { UserService } from '../user/user.service';
import { PrismaService } from '../prisma/prisma.service';
import { MailService } from '../mail/mail.service';
import {
  BadRequestException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';

jest.mock('bcrypt', () => ({
  compare: jest.fn(),
  hash: jest.fn(),
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const bcrypt = require('bcrypt') as {
  compare: jest.Mock;
  hash: jest.Mock;
};

describe('AuthService', () => {
  let service: AuthService;

  const mockUser = {
    id: 1,
    email: 'user@example.com',
    fullName: 'Test User',
    isActive: true,
    password: 'hashed-password',
  } as any;

  const userService = {
    findOne: jest.fn(),
    findByEmail: jest.fn(),
    getUserPermissions: jest.fn(),
    update: jest.fn(),
  };

  const jwtService = { signAsync: jest.fn() };

  const refreshTokenService = {
    createToken: jest.fn(),
    revoke: jest.fn(),
    validateAndRotate: jest.fn(),
  };

  const prisma = {
    passwordResetToken: {
      create: jest.fn(),
      findFirst: jest.fn(),
      deleteMany: jest.fn(),
    },
  };

  const mailService = { sendPasswordResetEmail: jest.fn() };

  // NODE_ENV !== 'production' keeps getCookieOptions() off the .miskbd.com domain.
  const configService = { get: jest.fn().mockReturnValue('test') };

  const makeRes = () => {
    const res: any = {};
    res.cookie = jest.fn().mockReturnValue(res);
    res.clearCookie = jest.fn().mockReturnValue(res);
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    res.send = jest.fn().mockReturnValue(res);
    return res;
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    configService.get.mockReturnValue('test');

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: UserService, useValue: userService },
        { provide: JwtService, useValue: jwtService },
        { provide: RefreshTokenService, useValue: refreshTokenService },
        { provide: ConfigService, useValue: configService },
        { provide: PrismaService, useValue: prisma },
        { provide: MailService, useValue: mailService },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('login', () => {
    it('signs a permissions-bearing token and sets both cookies', async () => {
      userService.findByEmail.mockResolvedValue(mockUser);
      bcrypt.compare.mockResolvedValue(true);
      userService.getUserPermissions.mockResolvedValue(['print:create']);
      jwtService.signAsync.mockResolvedValue('access-token');
      const expiresAt = new Date(Date.now() + 60_000);
      refreshTokenService.createToken.mockResolvedValue({
        cookieValue: '1.random',
        expiresAt,
      });

      const res = makeRes();
      const result = await service.login(mockUser.email, 'password', res);

      expect(userService.findByEmail).toHaveBeenCalledWith(mockUser.email);
      expect(bcrypt.compare).toHaveBeenCalledWith(
        'password',
        mockUser.password,
      );
      expect(jwtService.signAsync).toHaveBeenCalledWith({
        id: mockUser.id,
        permissions: ['print:create'],
      });
      expect(refreshTokenService.createToken).toHaveBeenCalledWith(mockUser.id);
      expect(res.cookie).toHaveBeenCalledWith(
        'refresh_token',
        '1.random',
        expect.objectContaining({ httpOnly: true, expires: expiresAt }),
      );
      expect(res.cookie).toHaveBeenCalledWith(
        'accessToken',
        'access-token',
        expect.objectContaining({ httpOnly: true }),
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        user: { name: mockUser.fullName, email: mockUser.email },
      });
      expect(result).toBe(res);
    });

    // login() catches everything and rethrows as BadRequestException, so both
    // the unknown-user and wrong-password paths surface the same way.
    it('rejects an unknown email', async () => {
      userService.findByEmail.mockResolvedValue(null);

      await expect(
        service.login('no@user', 'pass', makeRes()),
      ).rejects.toThrow(BadRequestException);
      expect(refreshTokenService.createToken).not.toHaveBeenCalled();
    });

    it('rejects a wrong password and issues no tokens', async () => {
      userService.findByEmail.mockResolvedValue(mockUser);
      bcrypt.compare.mockResolvedValue(false);

      await expect(
        service.login(mockUser.email, 'wrong', makeRes()),
      ).rejects.toThrow(BadRequestException);
      expect(jwtService.signAsync).not.toHaveBeenCalled();
      expect(refreshTokenService.createToken).not.toHaveBeenCalled();
    });
  });

  describe('refreshAccessToken', () => {
    it('rotates the refresh token and re-signs current permissions', async () => {
      const expiresAt = new Date(Date.now() + 60_000);
      refreshTokenService.validateAndRotate.mockResolvedValue({
        cookieValue: '2.rotated',
        expiresAt,
        userId: mockUser.id,
      });
      userService.getUserPermissions.mockResolvedValue(['print:read']);
      jwtService.signAsync.mockResolvedValue('new-access');

      const res = makeRes();
      const out = await service.refreshAccessToken(
        { cookies: { refresh_token: '1.old' } } as any,
        res,
      );

      expect(refreshTokenService.validateAndRotate).toHaveBeenCalledWith(
        '1.old',
      );
      expect(jwtService.signAsync).toHaveBeenCalledWith({
        id: mockUser.id,
        permissions: ['print:read'],
      });
      expect(res.cookie).toHaveBeenCalledWith(
        'refresh_token',
        '2.rotated',
        expect.objectContaining({ expires: expiresAt }),
      );
      expect(res.cookie).toHaveBeenCalledWith(
        'accessToken',
        'new-access',
        expect.any(Object),
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(out).toBe(res);
    });

    it('rejects when no refresh token cookie is present', async () => {
      await expect(
        service.refreshAccessToken({ cookies: {} } as any, makeRes()),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('rejects when the stored refresh token is invalid', async () => {
      refreshTokenService.validateAndRotate.mockRejectedValue(
        new Error('reuse detected'),
      );

      await expect(
        service.refreshAccessToken(
          { cookies: { refresh_token: '1.bad' } } as any,
          makeRes(),
        ),
      ).rejects.toThrow(UnauthorizedException);
    });
  });

  describe('logout', () => {
    it('revokes the refresh token by its id prefix and clears both cookies', async () => {
      const res = makeRes();
      await service.logout(
        { cookies: { refresh_token: '42.secret' } } as any,
        res,
      );

      expect(refreshTokenService.revoke).toHaveBeenCalledWith('42');
      expect(res.clearCookie).toHaveBeenCalledWith(
        'refresh_token',
        expect.any(Object),
      );
      expect(res.clearCookie).toHaveBeenCalledWith(
        'accessToken',
        expect.any(Object),
      );
      expect(res.json).toHaveBeenCalledWith({
        message: 'Logged out successfully',
      });
    });

    it('still clears the access token when no refresh cookie is present', async () => {
      const res = makeRes();
      await service.logout({ cookies: {} } as any, res);

      expect(refreshTokenService.revoke).not.toHaveBeenCalled();
      expect(res.clearCookie).toHaveBeenCalledWith(
        'accessToken',
        expect.any(Object),
      );
    });
  });

  describe('getCurrentUser', () => {
    it('returns public fields plus permissions and never the password', async () => {
      userService.findOne.mockResolvedValue(mockUser);
      userService.getUserPermissions.mockResolvedValue(['user:read']);

      const result = await service.getCurrentUser(mockUser.id);

      expect(result).toEqual({
        id: mockUser.id,
        email: mockUser.email,
        fullName: mockUser.fullName,
        isActive: mockUser.isActive,
        permissions: ['user:read'],
      });
      expect(result).not.toHaveProperty('password');
    });

    it('throws when the user no longer exists', async () => {
      userService.findOne.mockResolvedValue(null);

      await expect(service.getCurrentUser(999)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('changePassword', () => {
    const dto = { prevPassword: 'old', newPassword: 'new' } as any;

    it('hashes and stores the new password when the old one matches', async () => {
      userService.findOne.mockResolvedValue(mockUser);
      bcrypt.compare.mockResolvedValue(true);
      bcrypt.hash.mockResolvedValue('new-hash');

      const result = await service.changePassword(mockUser.id, dto);

      expect(bcrypt.compare).toHaveBeenCalledWith('old', mockUser.password);
      expect(userService.update).toHaveBeenCalledWith(mockUser.id, {
        password: 'new-hash',
      });
      expect(result).toEqual({ message: 'Password changed successfully' });
    });

    it('rejects an incorrect old password without writing anything', async () => {
      userService.findOne.mockResolvedValue(mockUser);
      bcrypt.compare.mockResolvedValue(false);

      await expect(service.changePassword(mockUser.id, dto)).rejects.toThrow(
        BadRequestException,
      );
      expect(userService.update).not.toHaveBeenCalled();
    });

    it('throws when the user does not exist', async () => {
      userService.findOne.mockResolvedValue(null);

      await expect(service.changePassword(999, dto)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('forgotPassword', () => {
    it('stores only a hash of the token and emails the raw token', async () => {
      userService.findByEmail.mockResolvedValue(mockUser);

      const result = await service.forgotPassword(mockUser.email);

      expect(prisma.passwordResetToken.create).toHaveBeenCalledTimes(1);
      const created = prisma.passwordResetToken.create.mock.calls[0][0];
      expect(created.data.userId).toBe(mockUser.id);
      expect(created.data.tokenHash).toMatch(/^[a-f0-9]{64}$/);
      expect(created.data.expiresAt.getTime()).toBeGreaterThan(Date.now());

      expect(mailService.sendPasswordResetEmail).toHaveBeenCalledTimes(1);
      const [, rawToken] = mailService.sendPasswordResetEmail.mock.calls[0];
      // The raw token must never equal what is persisted.
      expect(rawToken).not.toBe(created.data.tokenHash);

      expect(result).toEqual({
        message:
          'If this email is registered, a password reset link has been sent.',
      });
    });

    it('does not disclose whether an email is registered', async () => {
      userService.findByEmail.mockResolvedValue(null);

      const result = await service.forgotPassword('stranger@example.com');

      expect(result).toEqual({
        message:
          'If this email is registered, a password reset link has been sent.',
      });
      expect(prisma.passwordResetToken.create).not.toHaveBeenCalled();
      expect(mailService.sendPasswordResetEmail).not.toHaveBeenCalled();
    });
  });

  describe('resetPassword', () => {
    it('updates the password and burns every outstanding token', async () => {
      prisma.passwordResetToken.findFirst.mockResolvedValue({
        userId: mockUser.id,
      });
      bcrypt.hash.mockResolvedValue('reset-hash');

      const result = await service.resetPassword('raw-token', 'new');

      // Lookup must be by hash, and must exclude expired rows.
      const where = prisma.passwordResetToken.findFirst.mock.calls[0][0].where;
      expect(where.tokenHash).toMatch(/^[a-f0-9]{64}$/);
      expect(where.expiresAt.gt).toBeInstanceOf(Date);

      expect(userService.update).toHaveBeenCalledWith(mockUser.id, {
        password: 'reset-hash',
      });
      expect(prisma.passwordResetToken.deleteMany).toHaveBeenCalledWith({
        where: { userId: mockUser.id },
      });
      expect(result).toEqual({
        message: 'Password has been successfully reset',
      });
    });

    it('rejects an invalid or expired token without touching the password', async () => {
      prisma.passwordResetToken.findFirst.mockResolvedValue(null);

      await expect(service.resetPassword('bad', 'new')).rejects.toThrow(
        BadRequestException,
      );
      expect(userService.update).not.toHaveBeenCalled();
    });
  });
});

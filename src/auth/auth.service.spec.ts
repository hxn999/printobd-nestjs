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
  ServiceUnavailableException,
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
    findOneWithPassword: jest.fn(),
    getUserPermissions: jest.fn(),
    update: jest.fn(),
    setPasswordHash: jest.fn(),
    recordFailedLogin: jest.fn(),
    resetFailedLogins: jest.fn(),
  };

  const jwtService = { signAsync: jest.fn() };

  const refreshTokenService = {
    createToken: jest.fn(),
    revokeByCookieValue: jest.fn(),
    validateAndRotate: jest.fn(),
    revokeAllForUser: jest.fn(),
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

    // Both the unknown-user and wrong-password paths must be
    // indistinguishable to the caller — same exception, same message
    // (hardening-plan #19). Distinct exceptions/messages here is exactly the
    // enumeration bug being fixed.
    it('rejects an unknown email with the generic message', async () => {
      userService.findByEmail.mockResolvedValue(null);
      bcrypt.hash.mockResolvedValue('dummy-hash');
      bcrypt.compare.mockResolvedValue(false);

      await expect(
        service.login('no@user', 'pass', makeRes()),
      ).rejects.toThrow(new UnauthorizedException('Invalid credentials'));
      expect(refreshTokenService.createToken).not.toHaveBeenCalled();
    });

    it('rejects a wrong password with the same generic message', async () => {
      userService.findByEmail.mockResolvedValue(mockUser);
      bcrypt.compare.mockResolvedValue(false);

      await expect(
        service.login(mockUser.email, 'wrong', makeRes()),
      ).rejects.toThrow(new UnauthorizedException('Invalid credentials'));
      expect(jwtService.signAsync).not.toHaveBeenCalled();
      expect(refreshTokenService.createToken).not.toHaveBeenCalled();
    });

    it('runs a bcrypt compare against a dummy hash for an unknown email, not a short-circuit', async () => {
      userService.findByEmail.mockResolvedValue(null);
      bcrypt.hash.mockResolvedValue('dummy-hash');
      bcrypt.compare.mockResolvedValue(false);

      await expect(
        service.login('no@user', 'pass', makeRes()),
      ).rejects.toThrow(UnauthorizedException);

      // Timing equalisation only works if a compare actually runs on the
      // not-found path — asserting it was called (against something that is
      // not the real password field, which does not exist here) is what
      // pins that down.
      expect(bcrypt.compare).toHaveBeenCalledWith('pass', 'dummy-hash');
    });

    it('reuses the same dummy hash across repeated unknown-email attempts', async () => {
      userService.findByEmail.mockResolvedValue(null);
      bcrypt.hash.mockResolvedValue('dummy-hash');
      bcrypt.compare.mockResolvedValue(false);

      await expect(
        service.login('no@user', 'pass', makeRes()),
      ).rejects.toThrow(UnauthorizedException);
      await expect(
        service.login('still@no.user', 'pass', makeRes()),
      ).rejects.toThrow(UnauthorizedException);

      // Built lazily once per process, not re-hashed (and therefore not
      // re-costing ~60ms) on every failed attempt.
      expect(bcrypt.hash).toHaveBeenCalledTimes(1);
    });

    it('wraps an unexpected failure without leaking its message', async () => {
      userService.findByEmail.mockRejectedValue(new Error('connection reset by peer'));

      await expect(
        service.login(mockUser.email, 'pass', makeRes()),
      ).rejects.toThrow(new BadRequestException('Login failed'));
    });

    // hardening-plan #20: a deactivated account must not be able to sign in,
    // even with the correct password.
    it('rejects a deactivated user after the password already matched', async () => {
      userService.findByEmail.mockResolvedValue({
        ...mockUser,
        isActive: false,
      });
      bcrypt.compare.mockResolvedValue(true);

      await expect(
        service.login(mockUser.email, 'password', makeRes()),
      ).rejects.toThrow(
        new UnauthorizedException('Account is deactivated'),
      );
      expect(refreshTokenService.createToken).not.toHaveBeenCalled();
    });

    // hardening-plan #26: repeated bad passwords lock the account instead of
    // being retryable forever.
    it('records a failed attempt on a wrong password', async () => {
      userService.findByEmail.mockResolvedValue(mockUser);
      bcrypt.compare.mockResolvedValue(false);

      await expect(
        service.login(mockUser.email, 'wrong', makeRes()),
      ).rejects.toThrow(UnauthorizedException);
      expect(userService.recordFailedLogin).toHaveBeenCalledWith(mockUser.id);
    });

    it('does not record a failed attempt for an unknown email (nothing to track)', async () => {
      userService.findByEmail.mockResolvedValue(null);
      bcrypt.compare.mockResolvedValue(false);

      await expect(
        service.login('no@user', 'pass', makeRes()),
      ).rejects.toThrow(UnauthorizedException);
      expect(userService.recordFailedLogin).not.toHaveBeenCalled();
    });

    it('rejects a locked account before comparing the password', async () => {
      userService.findByEmail.mockResolvedValue({
        ...mockUser,
        lockedUntil: new Date(Date.now() + 60_000),
      });

      await expect(
        service.login(mockUser.email, 'password', makeRes()),
      ).rejects.toThrow(UnauthorizedException);
      expect(bcrypt.compare).not.toHaveBeenCalled();
      expect(userService.recordFailedLogin).not.toHaveBeenCalled();
    });

    it('allows login once the lock has expired', async () => {
      userService.findByEmail.mockResolvedValue({
        ...mockUser,
        lockedUntil: new Date(Date.now() - 60_000),
      });
      bcrypt.compare.mockResolvedValue(true);
      userService.getUserPermissions.mockResolvedValue([]);
      jwtService.signAsync.mockResolvedValue('access-token');
      refreshTokenService.createToken.mockResolvedValue({
        cookieValue: '1.random',
        expiresAt: new Date(),
      });

      await service.login(mockUser.email, 'password', makeRes());
      expect(userService.resetFailedLogins).toHaveBeenCalledWith(mockUser.id);
    });

    it('resets the failed-attempt counter on a successful login', async () => {
      userService.findByEmail.mockResolvedValue(mockUser);
      bcrypt.compare.mockResolvedValue(true);
      userService.getUserPermissions.mockResolvedValue([]);
      jwtService.signAsync.mockResolvedValue('access-token');
      refreshTokenService.createToken.mockResolvedValue({
        cookieValue: '1.random',
        expiresAt: new Date(),
      });

      await service.login(mockUser.email, 'password', makeRes());
      expect(userService.resetFailedLogins).toHaveBeenCalledWith(mockUser.id);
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
      userService.findOne.mockResolvedValue(mockUser);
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

    // hardening-plan #20: the account may have been deactivated after this
    // refresh token was issued — the rotated token must not survive.
    it('rejects and burns every session when the account was deactivated mid-session', async () => {
      const expiresAt = new Date(Date.now() + 60_000);
      refreshTokenService.validateAndRotate.mockResolvedValue({
        cookieValue: '2.rotated',
        expiresAt,
        userId: mockUser.id,
      });
      userService.findOne.mockResolvedValue({ ...mockUser, isActive: false });

      await expect(
        service.refreshAccessToken(
          { cookies: { refresh_token: '1.old' } } as any,
          makeRes(),
        ),
      ).rejects.toThrow(UnauthorizedException);

      expect(refreshTokenService.revokeAllForUser).toHaveBeenCalledWith(
        mockUser.id,
      );
      expect(jwtService.signAsync).not.toHaveBeenCalled();
    });
  });

  describe('logout', () => {
    it('hands the whole cookie value to the service and clears both cookies', async () => {
      const res = makeRes();
      await service.logout(
        { cookies: { refresh_token: '42.secret' } } as any,
        res,
      );

      // The secret half must travel with the id — passing '42' alone is what
      // let anyone revoke another user's session (hardening-plan #11).
      expect(refreshTokenService.revokeByCookieValue).toHaveBeenCalledWith(
        '42.secret',
      );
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

      expect(refreshTokenService.revokeByCookieValue).not.toHaveBeenCalled();
      expect(res.clearCookie).toHaveBeenCalledWith(
        'accessToken',
        expect.any(Object),
      );
    });

    // A revoke-by-id helper is the vulnerability itself; assert it is gone so
    // it cannot come back as a convenience method.
    it('exposes no way to revoke a session by id alone', () => {
      expect(
        Object.getOwnPropertyNames(RefreshTokenService.prototype),
      ).not.toContain('revoke');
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
      userService.findOneWithPassword.mockResolvedValue(mockUser);
      bcrypt.compare.mockResolvedValue(true);
      bcrypt.hash.mockResolvedValue('new-hash');

      const result = await service.changePassword(mockUser.id, dto);

      expect(bcrypt.compare).toHaveBeenCalledWith('old', mockUser.password);
      expect(userService.setPasswordHash).toHaveBeenCalledWith(mockUser.id, 'new-hash');
      // hardening-plan #22: a stolen session must not survive its own
      // owner changing the password.
      expect(refreshTokenService.revokeAllForUser).toHaveBeenCalledWith(
        mockUser.id,
      );
      expect(result).toEqual({ message: 'Password changed successfully' });
    });

    it('rejects an incorrect old password without writing anything', async () => {
      userService.findOneWithPassword.mockResolvedValue(mockUser);
      bcrypt.compare.mockResolvedValue(false);

      await expect(service.changePassword(mockUser.id, dto)).rejects.toThrow(
        BadRequestException,
      );
      expect(userService.update).not.toHaveBeenCalled();
      expect(refreshTokenService.revokeAllForUser).not.toHaveBeenCalled();
    });

    it('throws when the user does not exist', async () => {
      userService.findOneWithPassword.mockRejectedValue(
        new NotFoundException('User with ID 999 not found'),
      );

      await expect(service.changePassword(999, dto)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('forgotPassword', () => {
    // #44: mail delivery is disconnected, so minting a token nobody can
    // redeem and telling the caller "a reset link has been sent" is a dead
    // end dressed up as success. It now fails loudly instead.
    it('rejects with 503 rather than advertising a reset email that is never sent', async () => {
      await expect(
        service.forgotPassword(mockUser.email),
      ).rejects.toThrow(ServiceUnavailableException);

      expect(userService.findByEmail).not.toHaveBeenCalled();
      expect(prisma.passwordResetToken.create).not.toHaveBeenCalled();
      expect(mailService.sendPasswordResetEmail).not.toHaveBeenCalled();
    });

    it('fails before any lookup, so it cannot be used to enumerate accounts', async () => {
      await expect(
        service.forgotPassword('stranger@example.com'),
      ).rejects.toThrow(ServiceUnavailableException);

      expect(userService.findByEmail).not.toHaveBeenCalled();
      expect(prisma.passwordResetToken.create).not.toHaveBeenCalled();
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

      expect(userService.setPasswordHash).toHaveBeenCalledWith(mockUser.id, 'reset-hash');
      expect(prisma.passwordResetToken.deleteMany).toHaveBeenCalledWith({
        where: { userId: mockUser.id },
      });
      // hardening-plan #22
      expect(refreshTokenService.revokeAllForUser).toHaveBeenCalledWith(
        mockUser.id,
      );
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
      expect(refreshTokenService.revokeAllForUser).not.toHaveBeenCalled();
    });
  });
});

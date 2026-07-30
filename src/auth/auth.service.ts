import {
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { UserService } from '../user/user.service';
import * as bcrypt from 'bcrypt';
import { JwtService } from '@nestjs/jwt';
import { RefreshTokenService } from './refreshToken.service';
import { Request, Response } from 'express';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
// SMTP disconnected — re-add to restore password reset emails.
// import { MailService } from '../mail/mail.service';
import { PasswordChangeDto } from './dto/passwordChangeDto';
import * as crypto from 'crypto';

// #33: emails are PII and were logged in full on every login/forgot-password
// attempt. Keep enough to correlate a support ticket without writing the
// full address to disk.
function redactEmail(email: string): string {
  const [local, domain] = email.split('@');
  if (!domain) return '***';
  return `${local.slice(0, 2)}***@${domain}`;
}

// #44: MailService is disconnected (see the commented import/constructor
// param below). Delivering no email while still telling the caller "a reset
// link has been sent" is a dead end for the user and papers over an outage.
// Flip once MailModule is wired back up.
const MAIL_ENABLED = false;

export type UserPayload = {
  id: number;
  permissions: string[];
};

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly isProduction: boolean;
  private dummyPasswordHashPromise?: Promise<string>;

  constructor(
    private userService: UserService,
    private jwtService: JwtService,
    private refreshTokenService: RefreshTokenService,
    private configService: ConfigService,
    private prisma: PrismaService,
    // SMTP disconnected — re-add to restore password reset emails.
    // private mailService: MailService,
  ) {
    this.isProduction =
      this.configService.get<string>('NODE_ENV') === 'production';
  }

  private getCookieOptions(expires?: Date) {
    const baseOptions: any = {
      httpOnly: true,
      path: '/',
    };

    if (this.isProduction) {
      const domain = this.configService.get<string>('COOKIE_DOMAIN')?.trim();
      return {
        ...baseOptions,
        secure: true,
        sameSite: 'lax' as const,
        ...(domain ? { domain } : {}),
        expires,
      };
    } else {
      return {
        ...baseOptions,
        secure: false,
        sameSite: 'lax' as const,
        expires,
      };
    }
  }

  async login(email: string, password: string, res: Response): Promise<any> {
    try {
      this.logger.log(`Login attempt for email: ${redactEmail(email)}`);
      const foundUser = await this.userService.findByEmail(email);

      // #26: a locked account never reaches its real hash, so the lockout
      // can't be ground through.
      //
      // The response is the *same* generic 401 as every other failure (#19).
      // A distinct "temporarily locked" message was an enumeration oracle
      // that needed no password at all: five junk attempts against an email,
      // then a sixth — "locked" means the account exists, "invalid
      // credentials" means it never did. The compare against the dummy hash
      // keeps the latency equal too, so neither the body nor the clock
      // distinguishes this path. The reason is recorded server-side only.
      if (foundUser?.lockedUntil && foundUser.lockedUntil > new Date()) {
        this.logger.warn(`Login blocked for locked user ID: ${foundUser.id}`);
        await bcrypt.compare(password, await this.dummyPasswordHash());
        throw new UnauthorizedException('Invalid credentials');
      }

      // Always run a bcrypt compare, real hash or not, so "no such account"
      // and "wrong password" cost the same wall-clock time and can't be
      // told apart by response latency either (#19).
      const isPasswordMatched = await bcrypt.compare(
        password,
        foundUser?.password ?? (await this.dummyPasswordHash()),
      );

      if (!foundUser || !isPasswordMatched) {
        if (foundUser) await this.userService.recordFailedLogin(foundUser.id);
        this.logger.warn(`Login failed for email: ${redactEmail(email)}`);
        throw new UnauthorizedException('Invalid credentials');
      }

      // Checked only after a successful password match, so this can never be
      // used to probe whether an email exists (#19) — reaching this branch
      // already requires knowing the account's password.
      if (!foundUser.isActive) {
        this.logger.warn(
          `Login blocked for deactivated user ID: ${foundUser.id}`,
        );
        throw new UnauthorizedException('Account is deactivated');
      }

      await this.userService.resetFailedLogins(foundUser.id);

      const permissions = await this.userService.getUserPermissions(
        foundUser.id,
      );

      const payload: UserPayload = {
        id: foundUser.id,
        permissions,
      };

      const accessToken = await this.jwtService.signAsync(payload);
      const { cookieValue, expiresAt } =
        await this.refreshTokenService.createToken(foundUser.id);

      res.cookie(
        'refresh_token',
        cookieValue,
        this.getCookieOptions(expiresAt),
      );

      const accessTokenExpiry = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes
      res.cookie(
        'accessToken',
        accessToken,
        this.getCookieOptions(accessTokenExpiry),
      );

      this.logger.log(`Login successful for user ID: ${foundUser.id}`);
      return res.status(200).json({
        user: {
          name: foundUser.fullName,
          email: foundUser.email,
        },
      });
    } catch (error: any) {
      // A known auth failure (invalid credentials) carries its own status
      // and a message already safe to return — rethrow it as-is. Anything
      // else is unexpected (DB, JWT signing, ...) and its message is not
      // something to hand back to the caller verbatim.
      if (error instanceof HttpException) throw error;
      this.logger.error(`Login error: ${error.message}`);
      throw new BadRequestException('Login failed');
    }
  }

  /** Lazily built once per process; bcrypt.compare against it always fails. */
  private dummyPasswordHash(): Promise<string> {
    this.dummyPasswordHashPromise ??= bcrypt.hash(
      crypto.randomBytes(32).toString('hex'),
      10,
    );
    return this.dummyPasswordHashPromise;
  }

  async logout(req: Request, res: Response): Promise<any> {
    this.logger.log(`Logout attempt`);
    const token = req.cookies['refresh_token'];

    if (typeof token === 'string' && token) {
      // The whole cookie value goes to the service, which verifies the secret
      // half before revoking. Splitting an id out here was the bug: any id
      // with any suffix ended that user's session.
      await this.refreshTokenService.revokeByCookieValue(token);
      res.clearCookie('refresh_token', this.getCookieOptions());
    }

    res.clearCookie('accessToken', this.getCookieOptions());
    this.logger.log(`Logged out successfully`);
    res.json({ message: 'Logged out successfully' }).send();
  }

  async refreshAccessToken(req: Request, res: Response) {
    this.logger.log(`Access token refresh attempt`);
    const token = req.cookies['refresh_token'];
    if (!token) {
      this.logger.warn(`Access token refresh failed: No refresh token present`);
      throw new UnauthorizedException('No refresh token');
    }

    try {
      const { cookieValue, expiresAt, userId } =
        await this.refreshTokenService.validateAndRotate(token);

      // A rotated token is minted before we know the account is still
      // active — if it was deactivated mid-session, burn every outstanding
      // token (including the one just issued) rather than handing back a
      // working access token for a switched-off account (#20).
      const user = await this.userService.findOne(userId);
      if (!user.isActive) {
        this.logger.warn(`Refresh blocked for deactivated user ID: ${userId}`);
        await this.refreshTokenService.revokeAllForUser(userId);
        throw new UnauthorizedException('Account is deactivated');
      }

      const permissions = await this.userService.getUserPermissions(userId);

      const payload: UserPayload = {
        id: userId,
        permissions,
      };

      const newAccessToken = await this.jwtService.signAsync(payload);

      res.cookie(
        'refresh_token',
        cookieValue,
        this.getCookieOptions(expiresAt),
      );

      const accessTokenExpiry = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes
      res.cookie(
        'accessToken',
        newAccessToken,
        this.getCookieOptions(accessTokenExpiry),
      );

      this.logger.log(
        `Access token refreshed successfully for user ID: ${userId}`,
      );
      return res
        .status(200)
        .json({ message: 'Access token refreshed successfully' });
    } catch (err: any) {
      this.logger.warn(`Access token refresh failed: ${err.message}`);
      // Same rule as login's catch: a known auth failure already carries a
      // safe message, anything else (a Prisma error, a JWT signing failure)
      // does not — `UnauthorizedException(err.message)` handed the caller
      // whatever the underlying layer said, which is the #28 leak wearing a
      // 401. Deactivation keeps its own message; it is only reachable with a
      // valid refresh token, so it reveals nothing to a stranger.
      if (err instanceof HttpException) throw err;
      throw new UnauthorizedException('Invalid refresh token');
    }
  }

  async getCurrentUser(userId: number): Promise<any> {
    this.logger.log(`Fetch current user details for user ID: ${userId}`);
    const user = await this.userService.findOne(userId);

    if (!user) {
      this.logger.warn(
        `Fetch current user details failed: User not found for user ID: ${userId}`,
      );
      throw new NotFoundException('User not found');
    }

    const permissions = await this.userService.getUserPermissions(userId);

    // Return public user information (exclude password)
    return {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      isActive: user.isActive,
      permissions,
    };
  }

  async changePassword(userId: number, dto: PasswordChangeDto): Promise<any> {
    this.logger.log(`Password change attempt for user ID: ${userId}`);
    const user = await this.userService.findOneWithPassword(userId);

    const isMatched = await bcrypt.compare(dto.prevPassword, user.password);
    if (!isMatched) throw new BadRequestException('Incorrect old password');

    const newHashedPassword = await bcrypt.hash(dto.newPassword, 10);
    await this.userService.setPasswordHash(userId, newHashedPassword);

    // A stolen or shared session must not survive its own owner changing the
    // password (#22). The 15-minute access token TTL is the accepted residual
    // window — this only needs to stop the session from being renewable.
    await this.refreshTokenService.revokeAllForUser(userId);

    this.logger.log(`Password changed successfully for user ID: ${userId}`);
    return { message: 'Password changed successfully' };
  }

  async forgotPassword(email: string): Promise<any> {
    if (!MAIL_ENABLED) {
      // Fail loudly rather than minting a token nobody can ever redeem and
      // telling the caller it worked (#44). No DB row is written and no
      // email address is looked up, so this can't be used to enumerate
      // accounts either.
      throw new ServiceUnavailableException(
        'Password reset is temporarily unavailable. Please contact support.',
      );
    }

    this.logger.log(`Forgot password attempt for email: ${redactEmail(email)}`);
    const user = await this.userService.findByEmail(email);
    if (!user) {
      this.logger.warn(
        `Forgot password: User not found for email: ${redactEmail(email)}`,
      );
      return {
        message:
          'If this email is registered, a password reset link has been sent.',
      };
    }

    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 mins

    // Invalidate any tokens still outstanding for this user before minting a new one,
    // so requesting resets repeatedly cannot accumulate unbounded rows per email.
    await this.prisma.passwordResetToken.deleteMany({
      where: { userId: user.id },
    });

    await this.prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        tokenHash,
        expiresAt,
      },
    });

    // SMTP disconnected — re-add to restore password reset emails.
    // await this.mailService.sendPasswordResetEmail(user.email, token);
    this.logger.warn(
      `Password reset email NOT sent (SMTP disconnected): ${user.email}`,
    );

    return {
      message:
        'If this email is registered, a password reset link has been sent.',
    };
  }

  async resetPassword(token: string, newPassword: string): Promise<any> {
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

    const resetToken = await this.prisma.passwordResetToken.findFirst({
      where: {
        tokenHash,
        expiresAt: {
          gt: new Date(),
        },
      },
    });

    if (!resetToken) {
      this.logger.warn('Reset password failed: Invalid or expired token');
      throw new BadRequestException('Invalid or expired password reset token');
    }

    const newHashedPassword = await bcrypt.hash(newPassword, 10);
    await this.userService.setPasswordHash(
      resetToken.userId,
      newHashedPassword,
    );

    await this.prisma.passwordResetToken.deleteMany({
      where: { userId: resetToken.userId },
    });

    // Same reasoning as changePassword (#22): whoever reset the password
    // should be the only one left with a working session.
    await this.refreshTokenService.revokeAllForUser(resetToken.userId);

    this.logger.log(
      `Password successfully reset for user ID: ${resetToken.userId}`,
    );
    return { message: 'Password has been successfully reset' };
  }
}

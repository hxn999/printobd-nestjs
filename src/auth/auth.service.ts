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
import { GuestClaimService } from '../common/guest-claim.service';
import { GUEST_SESSION_COOKIE } from '../common/guest-session';
import {
  SESSION_ID_COOKIE,
  SESSION_ID_MAX_AGE_MS,
  generateSessionId,
} from '../common/session-id';
// SMTP disconnected — re-add to restore password reset emails.
// import { MailService } from '../mail/mail.service';
import { PasswordChangeDto } from './dto/passwordChangeDto';
import * as crypto from 'crypto';
import { OAuth2Client } from 'google-auth-library';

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

// Only role NAMEs are signed into the JWT — permissions are resolved
// per-request from these roles (via a short-TTL cache; see
// PermissionsCacheService) so a role/permission change takes effect within
// that TTL instead of only once the token expires/refreshes.
export type UserPayload = {
  id: number;
  roles: string[];
};

// What AuthGuard/PublicAuthGuard attach to `request.user` once they've
// resolved the token's roles into the current permission set.
export type AuthenticatedUser = UserPayload & {
  permissions: string[];
};

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly isProduction: boolean;
  private dummyPasswordHashPromise?: Promise<string>;
  // Undefined when GOOGLE_CLIENT_ID is unset (optional, see env.validation.ts)
  // — googleLogin checks this before touching the client.
  private readonly googleClientId?: string;
  private readonly googleClient?: OAuth2Client;

  constructor(
    private userService: UserService,
    private jwtService: JwtService,
    private refreshTokenService: RefreshTokenService,
    private configService: ConfigService,
    private prisma: PrismaService,
    private guestClaimService: GuestClaimService,
    // SMTP disconnected — re-add to restore password reset emails.
    // private mailService: MailService,
  ) {
    // #27 was gated on NODE_ENV === 'production' alone, so a deployed-but-
    // NODE_ENV=development stack (the dev sandbox — real HTTPS, two real
    // subdomains) minted secure:false, domain-less cookies: host-only on
    // dev-api.printobd.com and invisible to dev.printobd.com. COOKIE_DOMAIN
    // is only ever set for a real deployment (see .env.*), so its presence
    // is what actually distinguishes "deployed behind HTTPS" from "running
    // on bare localhost" — that's the condition secure/domain should follow.
    this.isProduction =
      this.configService.get<string>('NODE_ENV') === 'production' ||
      Boolean(this.configService.get<string>('COOKIE_DOMAIN')?.trim());

    this.googleClientId = this.configService.get<string>('GOOGLE_CLIENT_ID');
    if (this.googleClientId) {
      this.googleClient = new OAuth2Client(this.googleClientId);
    }
  }

  /**
   * Shared by every path that ends in a signed-in session (login,
   * googleLogin) — fetches the user's current roles, signs the access
   * token, mints a refresh token, and sets both session cookies. Pulled out
   * once so a third login method never has to re-derive this by hand.
   *
   * `refreshAccessToken` does NOT go through here: it rotates an existing
   * refresh-token row instead of minting a new one, and returns a different
   * response body — same split as the reference implementation this was
   * ported from.
   */
  private async issueSession(
    user: { id: number; fullName: string; email: string },
    res: Response,
    extra?: Record<string, unknown>,
    req?: Request,
  ): Promise<any> {
    // Before the session exists, while the guest cookie is still the identity
    // this request arrived with. Both sign-in paths funnel through here, so
    // claiming once covers email/password and Google alike.
    //
    // `req` is optional only so existing callers and tests that never had one
    // keep compiling; when it is absent nothing is claimed, which is the old
    // behaviour rather than a failure.
    await this.guestClaimService.claimForUser(
      user.id,
      req?.cookies?.[GUEST_SESSION_COOKIE],
    );

    const roles = await this.userService.getUserRoles(user.id);

    const payload: UserPayload = {
      id: user.id,
      roles,
    };

    const accessToken = await this.jwtService.signAsync(payload);
    const { cookieValue, expiresAt } =
      await this.refreshTokenService.createToken(user.id);

    res.cookie('refresh_token', cookieValue, this.getCookieOptions(expiresAt));

    res.cookie(
      'accessToken',
      accessToken,
      this.getCookieOptions(this.accessTokenCookieExpiry(accessToken)),
    );

    // The CSRF session identifier (session-id.ts). A *fresh* value on every
    // sign-in is the point: it retires whatever identifier the caller carried
    // before it authenticated, so a CSRF token minted under a pre-login
    // identity cannot follow the user into the session.
    this.setSessionIdCookie(res);

    // No `id` in the body — unlike the reference implementation, printobd's
    // documented response contract (docs/api/auth/google-login.md) never
    // included one; adding it here would be a silent API change.
    return res.status(200).json({
      user: {
        name: user.fullName,
        email: user.email,
      },
      ...extra,
    });
  }

  /**
   * When the browser should drop the access-token cookie.
   *
   * Read off the token we just signed rather than hardcoded, because the two
   * used to be separate numbers: the cookie said 15 minutes flat while the
   * JWT's own `exp` came from `JWT_EXPIRATION_TIME`. Raising that env var
   * therefore did nothing (the cookie still vanished at 15 minutes) and
   * lowering it left the browser holding a cookie whose token was already
   * dead. `decode`, not `verify` — this is reading a field out of a value we
   * minted three lines ago, not a trust decision.
   *
   * `undefined` (a session cookie) if there is somehow no `exp`, which is the
   * safe direction: the guard still rejects the token on its own merits.
   */
  private accessTokenCookieExpiry(token: string): Date | undefined {
    const decoded = this.jwtService.decode<{ exp?: number } | null>(token);
    return decoded?.exp ? new Date(decoded.exp * 1000) : undefined;
  }

  /** See session-id.ts for what this cookie is and, more importantly, is not. */
  private setSessionIdCookie(res: Response): void {
    res.cookie(
      SESSION_ID_COOKIE,
      generateSessionId(),
      this.getCookieOptions(new Date(Date.now() + SESSION_ID_MAX_AGE_MS)),
    );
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

  async login(
    email: string,
    password: string,
    res: Response,
    req?: Request,
  ): Promise<any> {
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

      this.logger.log(`Login successful for user ID: ${foundUser.id}`);
      return await this.issueSession(foundUser, res, undefined, req);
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

  /**
   * Fills the required `password` column for an account created via Google
   * Sign-In. Never handed back to the caller or emailed — email/password
   * login stays a dead end for this account until the user sets their own
   * password through change-password/forgot-password.
   */
  private generateRandomPassword(): string {
    return crypto.randomBytes(24).toString('base64url');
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
    // The session is over, so the name for it goes too — otherwise the next
    // sign-in would be handed a fresh one anyway, and any CSRF token still
    // held would keep validating against a session that no longer exists.
    res.clearCookie(SESSION_ID_COOKIE, this.getCookieOptions());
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
      // The order of the next three blocks is the whole fix for "the
      // dashboard logs me out after an hour".
      //
      // It used to be: rotate (which DELETED the presented row), then load the
      // user, then resolve roles, then sign — and only then set the cookies.
      // Three fallible awaits stood between destroying the old credential and
      // delivering the new one, and the `catch` below answers all of them with
      // a 401 and no `Set-Cookie` at all. One dropped Postgres connection —
      // routine on a pooled, scale-to-zero Neon endpoint, and most likely on
      // exactly this call, since a refresh at the expiry boundary is often the
      // first query after an idle stretch — therefore did not fail the
      // refresh, it ended the session. The browser kept a cookie whose row no
      // longer existed, so every subsequent attempt found nothing to validate
      // and the only way out was a full login. Nothing in the logs said so
      // either: the real error was swallowed into "Invalid refresh token".
      //
      // Now everything that can fail happens while the presented token is
      // still valid, and it is retired only once the replacement exists. A
      // failure anywhere in here costs the caller one 401 and nothing else —
      // they simply refresh again with the same cookie.
      const { tokenId, userId } =
        await this.refreshTokenService.validate(token);

      // Checked before the token is retired — a deactivated account must not
      // be handed a working access token (#20), and it costs it its session
      // either way.
      const user = await this.userService.findOne(userId);
      if (!user.isActive) {
        this.logger.warn(`Refresh blocked for deactivated user ID: ${userId}`);
        await this.refreshTokenService.revokeAllForUser(userId);
        throw new UnauthorizedException('Account is deactivated');
      }

      const roles = await this.userService.getUserRoles(userId);

      const payload: UserPayload = {
        id: userId,
        roles,
      };

      const newAccessToken = await this.jwtService.signAsync(payload);

      // Point of no return: from here on nothing is awaited except the
      // rotation itself, whose own failure leaves the presented token intact.
      const { cookieValue, expiresAt } = await this.refreshTokenService.rotate(
        tokenId,
        userId,
      );

      res.cookie(
        'refresh_token',
        cookieValue,
        this.getCookieOptions(expiresAt),
      );

      res.cookie(
        'accessToken',
        newAccessToken,
        this.getCookieOptions(this.accessTokenCookieExpiry(newAccessToken)),
      );

      // `sid` is deliberately NOT rotated here. The instinct on reading this
      // method is to refresh everything it touches, and that instinct is what
      // caused the bug this cookie exists to fix: the CSRF token the caller is
      // holding is bound to this identifier, so rotating it would invalidate
      // that token on every single refresh and 403 the caller's next mutating
      // request. It rotates at sign-in and is cleared at logout — nowhere else.
      //
      // The one exception is a session that predates this cookie: it has a
      // valid refresh token and no `sid` at all, so mint one now rather than
      // leaving it running on the empty-string identifier until it expires.
      if (!req.cookies?.[SESSION_ID_COOKIE]) {
        this.setSessionIdCookie(res);
      }

      this.logger.log(
        `Access token refreshed successfully for user ID: ${userId}`,
      );
      return res
        .status(200)
        .json({ message: 'Access token refreshed successfully' });
    } catch (err: any) {
      if (err instanceof HttpException) {
        this.logger.warn(`Access token refresh failed: ${err.message}`);
      } else {
        // Anything that is not an auth decision is an infrastructure fault
        // wearing a 401, and the generic message below is about to hide it.
        // This is why "the session just dies sometimes" was invisible for so
        // long: a Prisma connection error was logged at warn with the same
        // wording as an ordinary expired token. The caller still gets the safe
        // message; we keep the stack.
        this.logger.error(
          `Access token refresh failed with a non-auth error: ${err?.message}`,
          err?.stack,
        );
      }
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

    // One query, not three. This used to call findOne, getUserRoles and
    // getUserPermissions, each walking the same user→roles→role subtree.
    //
    // Still fetched directly and NOT through the permissions cache: this is a
    // one-off read rather than a per-request hot path, and it doubles as an
    // "am I actually seeing what's in the DB right now" check independent of
    // whatever the token and the cache currently think. Collapsing the queries
    // keeps that guarantee — caching it would throw the guarantee away.
    const user = await this.userService.findOneWithRolesAndPermissions(userId);

    if (!user) {
      this.logger.warn(
        `Fetch current user details failed: User not found for user ID: ${userId}`,
      );
      throw new NotFoundException('User not found');
    }

    // Return public user information (exclude password)
    return {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      isActive: user.isActive,
      roles: user.roles,
      permissions: user.permissions,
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

  async googleLogin(
    idToken: string,
    res: Response,
    req?: Request,
  ): Promise<any> {
    if (!this.googleClient) {
      throw new ServiceUnavailableException('Google sign-in is not configured');
    }

    this.logger.log('Google login attempt');

    let ticket;
    try {
      ticket = await this.googleClient.verifyIdToken({
        idToken,
        audience: this.googleClientId,
      });
    } catch (err: any) {
      // Verification failure (bad signature, wrong audience, expired token)
      // — never echo `err.message` back to the caller (#28-style leak), the
      // library's message can include token internals.
      this.logger.warn(`Google login failed: invalid idToken (${err.message})`);
      throw new UnauthorizedException('Invalid Google token');
    }

    const payload = ticket.getPayload();
    if (!payload?.email || !payload.email_verified || !payload.sub) {
      throw new UnauthorizedException('Google account has no verified email');
    }

    const randomPassword = this.generateRandomPassword();
    const hashedPassword = await bcrypt.hash(randomPassword, 10);
    const { user, isNewUser } = await this.userService.findOrCreateByGoogle(
      {
        googleId: payload.sub,
        email: payload.email,
        fullName: payload.name || 'New User',
        avatarUrl: payload.picture,
      },
      hashedPassword,
    );

    // Same rule as login (#20): an account switched off after it was linked
    // must not be revivable through the Google path either.
    if (!user.isActive) {
      this.logger.warn(
        `Google login blocked for deactivated user ID: ${user.id}`,
      );
      throw new UnauthorizedException('Account is deactivated');
    }

    this.logger.log(`Google login successful for user ID: ${user.id}`);
    return await this.issueSession(user, res, { isNewUser }, req);
  }
}

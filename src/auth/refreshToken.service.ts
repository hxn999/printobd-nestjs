import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { PrismaService } from '../prisma/prisma.service';

/**
 * How long a token that has just been rotated keeps working.
 *
 * Rotation used to `deleteMany` the presented row, which made the token
 * strictly single-use with no tolerance at all — and that is what ended
 * sessions. Two things broke on it:
 *
 *  1. **Concurrent refreshes.** Every panel on the dashboard 401s at the same
 *     instant when the access token expires, so several `POST /auth/refresh`
 *     calls go out on the same cookie. Exactly one could win; the rest were
 *     answered `401 Token invalid`, which the documented client contract
 *     (docs/api/auth/clients.md §3) reads as "the session is genuinely over".
 *     A client is *supposed* to single-flight refreshes, but the server
 *     must not turn a client that doesn't into a forced re-login.
 *
 *  2. **Anything failing after the row was gone.** See
 *     AuthService.refreshAccessToken — the old credential was destroyed
 *     several awaits before the replacement reached the browser.
 *
 * Within this window the presented token still authenticates and simply yields
 * another replacement. What it buys an attacker is one minute in which a
 * *stolen* token replayed before its legitimate holder rotates it is accepted
 * — the standard, deliberate trade of rotation grace, and far cheaper than the
 * alternative we actually shipped, which was logging everyone out hourly.
 * Outside the window the row is expired and the reuse checks below apply
 * unchanged.
 */
export const ROTATION_GRACE_MS = 60_000;

@Injectable()
export class RefreshTokenService {
  private readonly logger = new Logger(RefreshTokenService.name);
  private dummyHashPromise?: Promise<string>;

  constructor(private prisma: PrismaService) {}

  async createToken(userId: number, expiresInDays = 30) {
    const rawToken = crypto.randomBytes(64).toString('hex');
    const tokenHash = await bcrypt.hash(rawToken, 10);
    const expiresAt = new Date(
      Date.now() + expiresInDays * 24 * 60 * 60 * 1000,
    );

    const created = await this.prisma.refreshToken.create({
      data: {
        userId,
        tokenHash,
        expiresAt,
      },
    });

    // Rotation marks rows dead instead of deleting them (see `rotate`), so
    // without this the table grows by one row per refresh forever. Scoped to
    // the one user whose session we just touched, and never allowed to fail
    // the call it is riding on — a full table is a housekeeping problem, a
    // failed login is an outage.
    await this.purgeDeadTokens(userId);

    // cookie value: "<id>.<raw>"
    const cookieValue = `${created.id}.${rawToken}`;
    return { cookieValue, expiresAt, userId };
  }

  /**
   * Check a presented cookie without changing anything.
   *
   * Split out of `validateAndRotate` so the caller can do its fallible work —
   * loading the user, resolving roles, signing a JWT — while the presented
   * token is still valid, and consume it only once the replacement is ready
   * to hand back. The old order (consume, then three more awaits, then set
   * the cookie) meant a single dropped Postgres connection destroyed the
   * session permanently: the row was gone, the browser never received a
   * replacement, and every later refresh found nothing to validate.
   *
   * The only write on this path is the reuse wipe, which is the one case
   * where not writing is the dangerous option.
   */
  async validate(cookieValue: string): Promise<{
    tokenId: number;
    userId: number;
  }> {
    const [idStr, raw] = cookieValue.split('.');
    if (!idStr || !raw)
      throw new UnauthorizedException('Malformed refresh token');

    // Digits only, same gate as revokeByCookieValue. `parseInt('abc')` is
    // NaN, and `findUnique({ where: { id: NaN } })` reaches Prisma as an
    // invalid argument — a 500 out of a malformed *cookie*, which is
    // attacker-controlled input, where a 401 is the answer.
    if (!/^\d+$/.test(idStr))
      throw new UnauthorizedException('Malformed refresh token');
    const id = Number.parseInt(idStr, 10);
    if (!Number.isSafeInteger(id))
      throw new UnauthorizedException('Malformed refresh token');

    const record = await this.prisma.refreshToken.findUnique({ where: { id } });
    if (!record) throw new UnauthorizedException('Token invalid');

    // `expiresAt`, not `revoked`, is what ends a session now. Every path that
    // revokes — logout, password change, reset, deactivation, and rotation
    // itself — brings `expiresAt` forward at the same time: to *now* for a
    // deliberate revocation, to now + ROTATION_GRACE_MS for a rotation. So
    // this one comparison covers "expired", "logged out" and "rotated a while
    // ago" alike, while still letting a rotation's grace window through.
    //
    // Reading `revoked` on its own here would reopen bug 1 above; ignoring it
    // entirely would be worse. The invariant to keep is: nothing sets
    // `revoked: true` without also setting `expiresAt`.
    if (record.expiresAt < new Date())
      throw new UnauthorizedException('Token expired');

    const match = await bcrypt.compare(raw, record.tokenHash);
    if (!match) {
      // Possible token reuse — revoke all for user.
      // An UnauthorizedException, not a bare Error: any caller other than
      // AuthService.refreshAccessToken (which rewraps) would have turned a
      // forged cookie into a 500.
      await this.revokeAllForUser(record.userId);
      throw new UnauthorizedException('Possible token reuse detected');
    }

    return { tokenId: record.id, userId: record.userId };
  }

  /**
   * Retire the presented row and issue its replacement.
   *
   * `updateMany` guarded on `revoked: false` rather than `delete`, for the
   * same reason the previous implementation used `deleteMany`: two refreshes
   * racing on one cookie both reach here, and `delete` made the loser throw
   * P2025 (a 500). The difference is what happens to the loser now — it
   * observes `count === 0`, which means "someone else rotated this a moment
   * ago", and that is no longer an error. Both callers walk away with a
   * working token; the browser keeps whichever response lands last.
   */
  async rotate(tokenId: number, userId: number) {
    const { count } = await this.prisma.refreshToken.updateMany({
      where: { id: tokenId, revoked: false },
      data: {
        revoked: true,
        expiresAt: new Date(Date.now() + ROTATION_GRACE_MS),
      },
    });

    if (count === 0) {
      // Not a failure, but worth seeing in the logs: a burst of these means a
      // client is not single-flighting its refreshes (clients.md §3), which is
      // wasteful even though it now works.
      this.logger.log(
        `Refresh token ${tokenId} was already rotated by a concurrent refresh (user ID: ${userId})`,
      );
    }

    return this.createToken(userId);
  }

  /**
   * Kept for callers that have nothing to do between the two halves. The
   * refresh endpoint deliberately does NOT use it — see `validate`.
   */
  async validateAndRotate(cookieValue: string) {
    const { tokenId, userId } = await this.validate(cookieValue);
    return this.rotate(tokenId, userId);
  }

  /**
   * Revoke one session, identified by the *whole* cookie value.
   *
   * There is deliberately no method that revokes by id alone. The previous
   * `revoke(idStr)` did `update({ where: { id } })` with no hash check, so
   * `Cookie: refresh_token=417.anything` logged out user 417 and iterating the
   * id space was mass session denial. The secret half is now verified against
   * the stored hash before anything is written.
   *
   * Returns whether a session was actually revoked. Logout ignores the result
   * and clears the caller's cookies either way, so this is not an oracle.
   */
  async revokeByCookieValue(cookieValue: string): Promise<boolean> {
    const [idStr, raw] = cookieValue.split('.');
    if (!idStr || !raw) return false;

    // Digits only: parseInt would happily read '417abc' as 417.
    if (!/^\d+$/.test(idStr)) return false;
    const id = Number.parseInt(idStr, 10);
    if (!Number.isSafeInteger(id)) return false;

    const record = await this.prisma.refreshToken.findUnique({ where: { id } });
    if (!record) {
      // Compare against a throwaway hash so an absent id costs the same as a
      // present one — otherwise response time enumerates live token ids.
      await bcrypt.compare(raw, await this.dummyHash());
      return false;
    }

    const match = await bcrypt.compare(raw, record.tokenHash);
    if (!match) return false;

    await this.prisma.refreshToken.update({
      where: { id },
      data: this.revocation(),
    });
    return true;
  }

  /** Lazily built once per process; the value itself is never checkable. */
  private dummyHash(): Promise<string> {
    this.dummyHashPromise ??= bcrypt.hash(
      crypto.randomBytes(32).toString('hex'),
      10,
    );
    return this.dummyHashPromise;
  }

  async revokeAllForUser(userId: number) {
    await this.prisma.refreshToken.updateMany({
      where: { userId },
      data: this.revocation(),
    });
  }

  /**
   * What "revoked" means on the wire, in one place.
   *
   * `expiresAt: now` is not decoration. `validate` accepts a revoked row while
   * it is inside its rotation grace window, so a revocation that set only
   * `revoked: true` would leave the token usable for the rest of its 30 days —
   * logout, password change and deactivation would all silently stop working.
   */
  private revocation() {
    return { revoked: true, expiresAt: new Date() };
  }

  /**
   * Drop this user's rows that can no longer authenticate anything. Never
   * throws: it runs on the login and refresh paths, where a housekeeping
   * failure must not cost the caller their session.
   */
  private async purgeDeadTokens(userId: number): Promise<void> {
    try {
      await this.prisma.refreshToken.deleteMany({
        where: { userId, expiresAt: { lt: new Date() } },
      });
    } catch (err: any) {
      this.logger.warn(
        `Could not purge expired refresh tokens for user ID ${userId}: ${err?.message}`,
      );
    }
  }
}

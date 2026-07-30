import { Injectable, UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class RefreshTokenService {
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

    // cookie value: "<id>.<raw>"
    const cookieValue = `${created.id}.${rawToken}`;
    return { cookieValue, expiresAt, userId };
  }

  async validateAndRotate(cookieValue: string) {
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
    if (!record || record.revoked)
      throw new UnauthorizedException('Token invalid');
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

    // Rotate: consume the old row, then issue a new one.
    //
    // `deleteMany` + a count check rather than `delete`, because two
    // refreshes racing on the same cookie both reach here: `delete` made the
    // loser throw P2025 (a 500), while `deleteMany` reports 0 rows and the
    // loser gets a 401. Consuming the row is also what makes this the
    // single-use claim it is meant to be — exactly one of the two racers can
    // observe count 1.
    const { count } = await this.prisma.refreshToken.deleteMany({
      where: { id },
    });
    if (count !== 1) throw new UnauthorizedException('Token invalid');

    return this.createToken(record.userId);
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
      data: { revoked: true },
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
      data: { revoked: true },
    });
  }
}

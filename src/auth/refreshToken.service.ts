import { Injectable, UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class RefreshTokenService {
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
    const id = parseInt(idStr, 10);

    const record = await this.prisma.refreshToken.findUnique({ where: { id } });
    if (!record || record.revoked)
      throw new UnauthorizedException('Token invalid');
    if (record.expiresAt < new Date())
      throw new UnauthorizedException('Token expired');

    const match = await bcrypt.compare(raw, record.tokenHash);
    if (!match) {
      // Possible token reuse — revoke all for user
      await this.revokeAllForUser(record.userId);
      throw new Error('Possible token reuse detected');
    }

    // rotate: delete old, issue new
    await this.prisma.refreshToken.delete({ where: { id } });
    return this.createToken(record.userId);
  }

  async revoke(idStr: string) {
    const id = parseInt(idStr, 10);
    if (isNaN(id)) return;
    await this.prisma.refreshToken.update({
      where: { id },
      data: { revoked: true },
    });
  }

  async revokeAllForUser(userId: number) {
    await this.prisma.refreshToken.updateMany({
      where: { userId },
      data: { revoked: true },
    });
  }
}

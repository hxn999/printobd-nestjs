import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from 'src/generated/prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

/**
 * Fields stripped from every query on the model unless a call site explicitly
 * opts back in with `omit: { <field>: false }`.
 *
 * Exported so a test double can apply the same rule from the same source —
 * otherwise "the API never returns a password hash" (#18) would be asserted
 * against a fake that never had the omission in the first place.
 */
export const PRISMA_OMIT = { user: { password: true } } as const;

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit {
  private readonly logger = new Logger(PrismaService.name);

  constructor() {
    const adapter = new PrismaPg({
      connectionString: process.env.DATABASE_URL,
    });
    super({
      adapter,
      // #18: password hashes stop leaking to API clients at the source
      // rather than depending on every call site remembering an explicit
      // `select`. The two call sites that legitimately need the hash
      // (login, change-password) opt back in per-query with `omit: {
      // password: false }` — see user.service.ts findByEmail/
      // findOneWithPassword.
      omit: PRISMA_OMIT,
    });
  }
  async onModuleInit() {
    await this.$connect();
    this.logger.log('Connected to PostgreSQL');
  }
}

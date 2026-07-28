import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from 'src/generated/prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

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
      omit: { user: { password: true } },
    });
  }
  async onModuleInit() {
    await this.$connect();
    this.logger.log('Connected to PostgreSQL');
  }
}

import { Controller, Get } from '@nestjs/common';
import {
  HealthCheckService,
  HealthCheck,
  HealthIndicatorService,
  PrismaHealthIndicator,
} from '@nestjs/terminus';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { PrismaService } from 'src/prisma/prisma.service';

/**
 * Deploy gate. `deploy.ps1` polls this endpoint after rolling a stack and
 * rolls back if it does not go green, so it checks exactly the two
 * dependencies whose absence makes the API useless — Postgres and Redis —
 * and nothing that can flap (disk/memory thresholds would cause false
 * rollbacks on a busy box).
 */
@Controller('health')
export class HealthController {
  constructor(
    private health: HealthCheckService,
    private prismaIndicator: PrismaHealthIndicator,
    private prisma: PrismaService,
    private indicator: HealthIndicatorService,
    @InjectQueue('file-process') private queue: Queue,
  ) {}

  @Get()
  @HealthCheck()
  check() {
    return this.health.check([
      () => this.prismaIndicator.pingCheck('database', this.prisma),
      () => this.checkRedis(),
    ]);
  }

  private async checkRedis() {
    const check = this.indicator.check('redis');
    try {
      const client = await this.queue.client;
      const pong = await client.ping();
      if (pong !== 'PONG') {
        return check.down({ message: `unexpected PING reply: ${pong}` });
      }
      return check.up();
    } catch (e) {
      return check.down({ message: (e as Error).message });
    }
  }
}

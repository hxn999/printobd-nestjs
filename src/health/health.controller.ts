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
/**
 * How long the Postgres ping may take before /health reports the database
 * down. Terminus defaults to 1000ms, which only holds when the API sits next
 * to the database. On the VPS it does not: Neon is ~260ms away per round trip,
 * and after ~30s of idleness the first query has to re-establish its
 * connection, which costs several of those. With the default, every probe on
 * a quiet API timed out, Docker marked the container unhealthy, and Traefik
 * dropped its route — a 404 for everyone, which removed the last traffic that
 * could have kept the connection warm (2026-10-12).
 *
 * Must stay below the Docker HEALTHCHECK's own 5s timeout (docker/Dockerfile),
 * or the probe is killed before this can answer.
 */
const DATABASE_PING_TIMEOUT_MS = 4000;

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
      () =>
        this.prismaIndicator.pingCheck('database', this.prisma, {
          timeout: DATABASE_PING_TIMEOUT_MS,
        }),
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

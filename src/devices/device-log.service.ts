import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { DeviceIdentityService } from './device-identity.service';
import { DeviceLogBatchDto } from './dto/device-log-batch.dto';

/**
 * The directive the device gets back. Every field is optional and none of it is
 * persisted on the device across restarts — it is a way to turn the volume up
 * on one misbehaving machine for an hour, not configuration.
 */
export interface LogDirective {
  accepted: number;
  level?: string;
  flush_interval_s?: number;
  max_batch?: number;
}

/** Column width of DeviceLogEvent.message. The device already truncates to 120. */
const MESSAGE_COLUMN_WIDTH = 200;

@Injectable()
export class DeviceLogService {
  private readonly logger = new Logger(DeviceLogService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: DeviceIdentityService,
  ) {}

  /**
   * Ingest one batch.
   *
   * Duplicates are expected, not exceptional: the device holds records until
   * acknowledged and re-sends everything it is unsure about, so a flaky link
   * produces the same batch several times. `skipDuplicates` against the
   * (device, source, seq) unique is the whole dedupe mechanism, and a fully
   * replayed batch must still answer 200 — a non-2xx would make the device back
   * off and retry the same duplicates more slowly, forever.
   */
  async ingest(
    userId: number,
    batch: DeviceLogBatchDto,
  ): Promise<LogDirective> {
    const device = await this.identity.resolve(userId, batch.device_id);
    const events = batch.events ?? [];

    let accepted = 0;
    if (events.length > 0) {
      const result = await this.prisma.deviceLogEvent.createMany({
        skipDuplicates: true,
        data: events.map((event) => ({
          deviceRowId: device.id,
          source: batch.source,
          seq: BigInt(event.seq),
          tsMs: BigInt(event.ts_ms),
          level: event.level.toUpperCase(),
          component: event.component,
          event: event.event ?? null,
          orderId: event.order_id ?? null,
          message: event.message.slice(0, MESSAGE_COLUMN_WIDTH),
          version: event.version ?? null,
        })),
      });
      accepted = result.count;
    }

    // A gap is recorded once, against the sequence range of the batch that
    // reported it, so a reader can see *where* the hole is rather than only
    // that one exists. The device decrements its own counter by what it told us
    // and never zeroes it, so re-reporting the same drop is not possible.
    if (batch.dropped && batch.dropped > 0) {
      const seqs = events.map((e) => e.seq);
      await this.prisma.deviceLogGap.create({
        data: {
          deviceRowId: device.id,
          source: batch.source,
          dropped: BigInt(batch.dropped),
          seqLow: seqs.length ? BigInt(Math.min(...seqs)) : null,
          seqHigh: seqs.length ? BigInt(Math.max(...seqs)) : null,
        },
      });
      this.logger.warn(
        `device ${device.id} (${batch.source}) dropped ${batch.dropped} log records`,
      );
    }

    // No overrides today: returning only `accepted` leaves the device on its
    // own defaults (15s flush, 200 per batch). The fields exist so a level or
    // batch size can be pushed to one machine later without shipping a binary.
    return { accepted };
  }
}

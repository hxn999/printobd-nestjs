import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { DeviceIdentityService } from './device-identity.service';
import { UpdateResultDto } from './dto/update-result.dto';
import { MAX_DETAIL_LENGTH } from './manifest.constants';

/**
 * Results worth paging on: the device swapped binaries and could not get back
 * to a working state. Everything else either left the old version running
 * (`smoke_failed`, `stop_timeout` — the *good* failures) or is the system
 * declining to update on purpose.
 */
const ALARMING_RESULTS = new Set(['swap_failed', 'start_failed']);

/** Not failures at all: a machine mid-order refusing to update is correct behaviour. */
const DECLINED_RESULTS = new Set(['deferred_busy', 'deferred_window']);

@Injectable()
export class UpdateResultService {
  private readonly logger = new Logger(UpdateResultService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: DeviceIdentityService,
  ) {}

  async record(userId: number, dto: UpdateResultDto): Promise<void> {
    const device = await this.identity.resolve(userId, dto.device_id);

    const data = {
      fromVersion: dto.from_version ?? '',
      toVersion: dto.to_version ?? '',
      result: dto.result,
      detail: dto.detail?.slice(0, MAX_DETAIL_LENGTH) ?? null,
      logTail: dto.log_tail ?? null,
      startedAt: new Date(dto.started_at),
      finishedAt: new Date(dto.finished_at),
    };

    // Upsert, not create. The device queues these on disk and retries until
    // acknowledged, so the same attempt arriving twice is the normal case — a
    // 409 or a duplicate row would both be wrong. `attempt_id` is stable across
    // the device's own retries of one attempt, which is what makes this work.
    await this.prisma.deviceUpdateResult.upsert({
      where: {
        deviceRowId_attemptId_component: {
          deviceRowId: device.id,
          attemptId: dto.attempt_id,
          component: dto.component,
        },
      },
      update: data,
      create: {
        deviceRowId: device.id,
        attemptId: dto.attempt_id,
        component: dto.component,
        ...data,
      },
    });

    if (ALARMING_RESULTS.has(dto.result)) {
      this.logger.error(
        `device ${device.id} ${dto.component} ${dto.from_version} -> ${dto.to_version}: ` +
          `${dto.result} (${dto.detail ?? 'no detail'})`,
      );
    } else if (!DECLINED_RESULTS.has(dto.result) && dto.result !== 'success') {
      this.logger.warn(
        `device ${device.id} ${dto.component} update ${dto.result}: ${dto.detail ?? ''}`,
      );
    }
  }
}

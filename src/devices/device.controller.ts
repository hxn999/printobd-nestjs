import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Req,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Request } from 'express';
import { AuthGuard } from 'src/auth/auth.guard';
import { RequirePermissionGuard } from 'src/auth/require-permission.guard';
import { RequirePermissions } from 'src/auth/decorators/require-permissions.decorator';
import { PaginationQueryDto } from 'src/common/dto/pagination-query.dto';
import { CheckInService, Manifest } from './check-in.service';
import { DeviceInventoryService } from './device-inventory.service';
import { DeviceLogService, LogDirective } from './device-log.service';
import { UpdateResultService } from './update-result.service';
import { PrinterStateService } from './printer-state.service';
import { CheckInDto } from './dto/check-in.dto';
import { DeviceLogBatchDto } from './dto/device-log-batch.dto';
import { UpdateResultDto } from './dto/update-result.dto';
import { PrinterStateDto } from './dto/printer-state.dto';

/**
 * The three routes the print client's unattended machines call.
 *
 * AUTH: the same cookie JWT + CSRF as every other route — the device logs in
 * with the printer account's credentials and holds a session, so no new
 * credential ships to the fleet. `device_id` in these bodies identifies *which
 * machine of that account* is talking and nothing more; see
 * DeviceIdentityService for why that distinction is the whole design.
 *
 * VALIDATION: these handlers relax `forbidNonWhitelisted`, which the rest of
 * the API sets globally. A device runs a Go binary that ships on its own
 * schedule to machines that are expensive to reach, so a newer client adding a
 * field to its payload must not start getting 400s from an older backend. The
 * relaxation is one-way — unknown keys are dropped by `whitelist`, never
 * forwarded to Prisma.
 */
@Controller('devices')
@UseGuards(AuthGuard)
@UsePipes(
  new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: false,
    transform: true,
    transformOptions: { enableImplicitConversion: false },
  }),
)
export class DeviceController {
  constructor(
    private readonly checkInService: CheckInService,
    private readonly deviceInventoryService: DeviceInventoryService,
    private readonly deviceLogService: DeviceLogService,
    private readonly updateResultService: UpdateResultService,
    private readonly printerStateService: PrinterStateService,
  ) {}

  /**
   * The fleet, for a person rather than for a machine — and the one route here
   * that is not called by the print client.
   *
   * Note the guard: `RequirePermissionGuard` is applied to THIS METHOD, not to
   * the class. The three device routes below are authenticated as the printer
   * account the machine logs in as, and that account holds no RBAC permissions
   * — putting this decorator at class level would 403 every check-in in the
   * fleet, which is the kind of change that stops shops printing.
   *
   * `RELEASE_READ` because the caller is a release manager picking machines for
   * a device allowlist (see DeviceInventoryService), and this deliberately
   * returns the whole fleet rather than one account's machines.
   */
  @Get()
  @UseGuards(RequirePermissionGuard)
  @RequirePermissions('RELEASE_READ')
  findAll(@Query() query: PaginationQueryDto) {
    return this.deviceInventoryService.findAll(query);
  }

  /**
   * The only endpoint devices poll, and the fleet heartbeat: a device that has
   * not been seen for more than twice its `check_interval_s` is offline.
   *
   * Must answer 200 to be acted on. Every other status is a strict no-op on the
   * device's disk, which is the property that stops a backend outage from being
   * able to stop a machine printing.
   */
  @Post('checkin')
  @HttpCode(HttpStatus.OK)
  checkIn(@Req() req: Request, @Body() dto: CheckInDto): Promise<Manifest> {
    return this.checkInService.checkIn((req as any).user.id, dto);
  }

  /**
   * Batched log shipping. Answers 200 with a directive.
   *
   * The 1 MB ceiling is enforced by a dedicated body parser mounted in main.ts
   * (see device-log.limits.ts), not here — an oversized batch has to be
   * rejected before it is buffered, and 413 is a meaningful instruction to the
   * device rather than an error.
   */
  @Post('logs')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  postLogs(
    @Req() req: Request,
    @Body() dto: DeviceLogBatchDto,
  ): Promise<LogDirective> {
    return this.deviceLogService.ingest((req as any).user.id, dto);
  }

  /** Outcome of one update attempt. 204, and idempotent on `attempt_id`. */
  @Post('update-result')
  @HttpCode(HttpStatus.NO_CONTENT)
  async postUpdateResult(
    @Req() req: Request,
    @Body() dto: UpdateResultDto,
  ): Promise<void> {
    await this.updateResultService.record((req as any).user.id, dto);
  }

  /**
   * A machine reporting that it can, or cannot, print.
   *
   * Like the three routes above this carries NO `@RequirePermissions`, for the
   * same load-bearing reason: the device authenticates as the printer's own
   * account, which holds no RBAC permissions, so requiring one would 403 every
   * machine in the fleet. The printer is resolved from the session rather than
   * from the body, so a device can only ever speak about its own.
   *
   * The DTO refuses OFFLINE. A machine may close its own shop while it repairs
   * itself; it may not strand customers who have already paid. See
   * PrinterStateDto.
   */
  @Post('printer-state')
  @HttpCode(HttpStatus.NO_CONTENT)
  async postPrinterState(
    @Req() req: Request,
    @Body() dto: PrinterStateDto,
  ): Promise<void> {
    await this.printerStateService.set((req as any).user.id, dto);
  }
}

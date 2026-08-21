import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Req,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { PrintOrderService } from './print-order.service';
import { CreatePrintOrderDto } from './dto/create-print-order.dto';
import { PublicAuthGuard } from 'src/auth/public-auth.guard';
import { AuthGuard } from 'src/auth/auth.guard';
import { RequirePermissionGuard } from 'src/auth/require-permission.guard';
import { RequirePermissions } from 'src/auth/decorators/require-permissions.decorator';
import { Request } from 'express';
import { BulkUpdateOrderStatusDto } from './dto/update-order-status.dto';
import { Owner } from 'src/common/decorators/owner.decorator';
import { OwnerContext } from 'src/common/owner-context';
import { ReportProgressDto } from './dto/report-progress.dto';

/**
 * An order carries a customer's documents, their prices and their delivery
 * details, so nothing here is unauthenticated and nothing here is unscoped.
 *
 * Every route sources its identity from `@Owner()` — a guard-verified JWT or the
 * httpOnly guest cookie. `userId`/`anonId` in a body or a query string are not
 * consulted anywhere; that was docs/hardening-plan.md #7.
 */
@Controller('print-order')
export class PrintOrderController {
  constructor(private readonly printOrderService: PrintOrderService) {}

  /**
   * POST /print-order
   * Creates a print order, calculates cost, initiates payment.
   * Works for a signed-in user (cookie JWT) and for a guest (guest-session
   * cookie, issued by GuestSessionMiddleware).
   */
  @UseGuards(PublicAuthGuard)
  @Post()
  @HttpCode(HttpStatus.CREATED)
  create(
    @Body() createPrintOrderDto: CreatePrintOrderDto,
    @Owner() owner: OwnerContext,
  ) {
    return this.printOrderService.create(createPrintOrderDto, owner);
  }

  /** Cross-tenant listing. Administrative — every customer's orders. */
  @Get()
  @UseGuards(AuthGuard, RequirePermissionGuard)
  @RequirePermissions('PRINT_ORDER_READ')
  findAll(@Query('page') page: number = 1, @Query('limit') limit: number = 10) {
    return this.printOrderService.findAll(+page, +limit);
  }

  /** The caller's own orders — the listing a normal client actually wants. */
  @Get('my-prints')
  @UseGuards(PublicAuthGuard)
  findMine(
    @Owner() owner: OwnerContext,
    @Query('page') page: number = 1,
    @Query('limit') limit: number = 10,
  ) {
    return this.printOrderService.findMine(owner, +page, +limit);
  }

  @UseGuards(AuthGuard)
  @Get('my-printer-orders')
  findPrinterOrders(
    @Req() req: Request,
    @Query('page') page: number = 1,
    @Query('limit') limit: number = 10,
  ) {
    const userId = (req as any).user.id;
    return this.printOrderService.findPrinterOrders(userId, +page, +limit);
  }

  @UseGuards(AuthGuard)
  @Post('update-status')
  updateStatus(@Req() req: Request, @Body() dto: BulkUpdateOrderStatusDto) {
    const userId = (req as any).user.id;
    return this.printOrderService.updateStatuses(userId, dto);
  }

  /**
   * Live progress from the machine printing this order.
   *
   * Relaxes `forbidNonWhitelisted` for the same reason DeviceController does:
   * the caller is a Go binary on an unattended machine that ships on its own
   * schedule, and a newer client adding a field must not start getting 400s
   * from an older backend.
   */
  @UseGuards(AuthGuard)
  @Post(':id/progress')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UsePipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: false,
      transform: true,
      transformOptions: { enableImplicitConversion: false },
    }),
  )
  async reportProgress(
    @Req() req: Request,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ReportProgressDto,
  ): Promise<void> {
    await this.printOrderService.reportProgress((req as any).user.id, id, dto);
  }

  /**
   * GET /print-order/:id/details
   *
   * The whole order, for an administrator: every line item's print settings,
   * the upload behind it, its per-page ink coverage, the rate card that priced
   * the order, and a per-side recomputation of how each price was reached.
   *
   * Separate from `GET /:id` below rather than a widening of it, because the two
   * answer different questions for different callers. That route is owner- and
   * operator-scoped and returns what a customer is entitled to see about their
   * own order; this one is cross-tenant, gated on `PRINT_ORDER_READ`, and
   * returns the pricing inputs — the same split as `GET /` versus
   * `GET /my-prints`. An admin hitting `GET /:id` on a customer's order gets a
   * 404, which is the whole reason this exists.
   *
   * Still no object keys: the nested `fileProcess` is narrowed to the
   * processing facts, never `fileKey`/`fileUrl`/`printableKey`.
   */
  @Get(':id/details')
  @UseGuards(AuthGuard, RequirePermissionGuard)
  @RequirePermissions('PRINT_ORDER_READ')
  findOneForAdmin(@Param('id', ParseIntPipe) id: number) {
    return this.printOrderService.findOneForAdmin(id);
  }

  @Get(':id')
  @UseGuards(PublicAuthGuard)
  findOne(@Param('id', ParseIntPipe) id: number, @Owner() owner: OwnerContext) {
    return this.printOrderService.findOne(id, owner);
  }

  /**
   * Abandon an unpaid order, releasing the uploads locked to it (#4).
   *
   * Owner-only — the shop fulfils orders, it does not delete them — and refused
   * outright for anything paid or with a live checkout still open. See
   * `PrintOrderService.cancel` for why each of those is a separate refusal.
   */
  @Delete(':id')
  @UseGuards(PublicAuthGuard)
  cancel(@Param('id', ParseIntPipe) id: number, @Owner() owner: OwnerContext) {
    return this.printOrderService.cancel(id, owner);
  }
}

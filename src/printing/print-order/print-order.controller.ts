import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { PrintOrderService } from './print-order.service';
import { CreatePrintOrderDto } from './dto/create-print-order.dto';
import { PublicAuthGuard } from 'src/auth/public-auth.guard';
import { AuthGuard } from 'src/auth/auth.guard';
import { Request } from 'express';
import { BulkUpdateOrderStatusDto } from './dto/update-order-status.dto';

@Controller('print-order')
export class PrintOrderController {
  constructor(private readonly printOrderService: PrintOrderService) {}

  /**
   * POST /print-order
   * Creates a print order, calculates cost, initiates payment.
   * Supports both authenticated users (via cookie JWT) and anonymous users (anonId).
   */
  @UseGuards(PublicAuthGuard)
  @Post()
  @HttpCode(HttpStatus.CREATED)
  create(@Body() createPrintOrderDto: CreatePrintOrderDto) {
    return this.printOrderService.create(createPrintOrderDto);
  }

  @Get()
  findAll(
    @Query('page') page: number = 1,
    @Query('limit') limit: number = 10,
  ) {
    return this.printOrderService.findAll(+page, +limit);
  }

  @Get('my-prints')
  findByAnonId(
    @Query('anonId') anonId: string,
    @Query('page') page: number = 1,
    @Query('limit') limit: number = 10,
  ) {
    return this.printOrderService.findByAnonId(anonId, +page, +limit);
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
  updateStatus(
    @Req() req: Request,
    @Body() dto: BulkUpdateOrderStatusDto,
  ) {
    const userId = (req as any).user.id;
    return this.printOrderService.updateStatuses(userId, dto);
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.printOrderService.findOne(+id);
  }

}

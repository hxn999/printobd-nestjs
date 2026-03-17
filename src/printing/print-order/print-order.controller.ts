import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { PrintOrderService } from './print-order.service';
import { CreatePrintOrderDto } from './dto/create-print-order.dto';
import { PublicAuthGuard } from 'src/auth/public-auth.guard';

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
  findAll() {
    return this.printOrderService.findAll();
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.printOrderService.findOne(+id);
  }
}

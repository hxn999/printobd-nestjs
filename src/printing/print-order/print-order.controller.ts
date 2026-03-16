import { Controller, Get, Post, Body, Patch, Param, Delete } from '@nestjs/common';
import { PrintOrderService } from './print-order.service';
import { CreatePrintOrderDto } from './dto/create-print-order.dto';
import { UpdatePrintOrderDto } from './dto/update-print-order.dto';

@Controller('print-order')
export class PrintOrderController {
  constructor(private readonly printOrderService: PrintOrderService) {}

  @Post()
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

  @Patch(':id')
  update(@Param('id') id: string, @Body() updatePrintOrderDto: UpdatePrintOrderDto) {
    return this.printOrderService.update(+id, updatePrintOrderDto);
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.printOrderService.remove(+id);
  }
}

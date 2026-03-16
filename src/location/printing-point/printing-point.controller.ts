import { Controller, Get, Post, Body, Patch, Param, Delete } from '@nestjs/common';
import { PrintingPointService } from './printing-point.service';
import { CreatePrintingPointDto } from './dto/create-printing-point.dto';
import { UpdatePrintingPointDto } from './dto/update-printing-point.dto';

@Controller('printing-point')
export class PrintingPointController {
  constructor(private readonly printingPointService: PrintingPointService) {}

  @Post()
  create(@Body() createPrintingPointDto: CreatePrintingPointDto) {
    return this.printingPointService.create(createPrintingPointDto);
  }

  @Get()
  findAll() {
    return this.printingPointService.findAll();
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.printingPointService.findOne(+id);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() updatePrintingPointDto: UpdatePrintingPointDto) {
    return this.printingPointService.update(+id, updatePrintingPointDto);
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.printingPointService.remove(+id);
  }
}

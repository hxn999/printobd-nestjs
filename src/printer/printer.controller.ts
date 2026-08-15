import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  UseGuards,
  ParseIntPipe,
} from '@nestjs/common';
import { PrinterService } from './printer.service';
import { CreatePrinterDto } from './dto/create-printer.dto';
import { UpdatePrinterDto } from './dto/update-printer.dto';
import { AddPrinterPaperDto } from './dto/add-printer-paper.dto';
import { AddPrinterBannerPaperDto } from './dto/add-printer-banner-paper.dto';
import { AuthGuard } from '../auth/auth.guard';
import { RequirePermissionGuard } from '../auth/require-permission.guard';
import { RequirePermissions } from '../auth/decorators/require-permissions.decorator';

import {
  ApiTags,
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
} from '@nestjs/swagger';

@ApiTags('Printer')
@ApiBearerAuth()
@Controller('printer')
@UseGuards(AuthGuard, RequirePermissionGuard)
export class PrinterController {
  constructor(private readonly printerService: PrinterService) {}

  @Post()
  @RequirePermissions('PRINTER_WRITE')
  @ApiOperation({ summary: 'Create a new printer' })
  @ApiResponse({
    status: 201,
    description: 'The printer has been successfully created.',
  })
  @ApiResponse({ status: 400, description: 'Bad Request.' })
  @ApiResponse({
    status: 409,
    description:
      'Conflict - Duplicate printer name or printing point already has a printer.',
  })
  create(@Body() createPrinterDto: CreatePrinterDto) {
    return this.printerService.create(createPrinterDto);
  }

  @Get()
  @RequirePermissions('PRINTER_READ')
  @ApiOperation({ summary: 'Get all printers' })
  @ApiResponse({ status: 200, description: 'List of all printers.' })
  findAll() {
    return this.printerService.findAll();
  }

  @Get(':id')
  @RequirePermissions('PRINTER_READ')
  @ApiOperation({ summary: 'Get a printer by ID' })
  @ApiResponse({ status: 200, description: 'The printer details.' })
  @ApiResponse({ status: 404, description: 'Printer not found.' })
  findOne(@Param('id', ParseIntPipe) id: number) {
    return this.printerService.findOne(id);
  }

  @Patch(':id')
  @RequirePermissions('PRINTER_WRITE')
  @ApiOperation({ summary: 'Update a printer' })
  @ApiResponse({
    status: 200,
    description: 'The printer has been successfully updated.',
  })
  @ApiResponse({ status: 404, description: 'Printer not found.' })
  update(@Param('id', ParseIntPipe) id: number, @Body() updatePrinterDto: UpdatePrinterDto) {
    return this.printerService.update(id, updatePrinterDto);
  }

  @Post(':id/paper')
  @RequirePermissions('PRINTER_WRITE')
  @ApiOperation({
    summary:
      'Record a plain-paper refill (adds to the stored plain-page count)',
  })
  @ApiResponse({
    status: 201,
    description:
      'Paper added. Returns the printer with its new storedPlainPages.',
  })
  @ApiResponse({ status: 400, description: 'Bad Request.' })
  @ApiResponse({ status: 404, description: 'Printer not found.' })
  addPaper(
    @Param('id', ParseIntPipe) id: number,
    @Body() addPrinterPaperDto: AddPrinterPaperDto,
  ) {
    return this.printerService.addPaper(id, addPrinterPaperDto);
  }

  @Post(':id/banner-paper')
  @RequirePermissions('PRINTER_WRITE')
  @ApiOperation({
    summary:
      'Record a blue banner paper refill (adds to the stored banner-page count)',
  })
  @ApiResponse({
    status: 201,
    description:
      'Banner paper added. Returns the printer with its new storedBannerPages.',
  })
  @ApiResponse({ status: 400, description: 'Bad Request.' })
  @ApiResponse({ status: 404, description: 'Printer not found.' })
  addBannerPaper(
    @Param('id', ParseIntPipe) id: number,
    @Body() addPrinterBannerPaperDto: AddPrinterBannerPaperDto,
  ) {
    return this.printerService.addBannerPaper(id, addPrinterBannerPaperDto);
  }

  @Delete(':id')
  @RequirePermissions('PRINTER_WRITE')
  @ApiOperation({ summary: 'Delete a printer' })
  @ApiResponse({
    status: 200,
    description: 'The printer has been successfully deleted.',
  })
  @ApiResponse({ status: 404, description: 'Printer not found.' })
  remove(@Param('id', ParseIntPipe) id: number) {
    return this.printerService.remove(id);
  }
}

import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Query,
  Req,
  UseGuards,
  ParseIntPipe,
} from '@nestjs/common';
import { Request } from 'express';
import { PrinterService } from './printer.service';
import { CreatePrinterDto } from './dto/create-printer.dto';
import { UpdatePrinterDto } from './dto/update-printer.dto';
import { AddPrinterPaperDto } from './dto/add-printer-paper.dto';
import { AddPrinterBannerPaperDto } from './dto/add-printer-banner-paper.dto';
import { NextPaperTrayDto } from './dto/next-paper-tray.dto';
import { ConsumePaperDto } from './dto/consume-paper.dto';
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

  /**
   * The two routes below are called by the print client, not by a human.
   *
   * They carry NO `@RequirePermissions`, and that omission is load-bearing.
   * The machine authenticates as the printer's own account, which holds no
   * RBAC permissions at all, so requiring one here would 403 every device in
   * the fleet. `RequirePermissionGuard` passes a handler that declares no
   * permissions, and this controller declares them per-method rather than at
   * class level, so leaving the decorator off is sufficient and safe.
   *
   * Declared ahead of `@Get(':id')` so a literal path segment is never offered
   * to the parameterised route.
   */
  @Get('paper/next-tray')
  @ApiOperation({
    summary: 'Which cassette the print client should use for its next chunk',
  })
  @ApiResponse({ status: 200, description: 'The tray to use, and both counts.' })
  nextPaperTray(@Req() req: Request, @Query() query: NextPaperTrayDto) {
    const userId = (req as any).user.id;
    return this.printerService.nextPaperTray(userId, query.device_id);
  }

  @Post('paper/consume')
  @ApiOperation({
    summary: "Record one chunk's sheets as taken from a named cassette",
  })
  @ApiResponse({
    status: 201,
    description:
      'Recorded. Idempotent on idem_key: a repeat reports success without ' +
      'deducting again.',
  })
  @ApiResponse({ status: 404, description: 'Order not found for this printer.' })
  consumePaper(@Req() req: Request, @Body() dto: ConsumePaperDto) {
    const userId = (req as any).user.id;
    return this.printerService.consumePaper(userId, dto);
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

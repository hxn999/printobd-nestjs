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
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
} from '@nestjs/swagger';
import { PrintingPointService } from './printing-point.service';
import { CreatePrintingPointDto } from './dto/create-printing-point.dto';
import { UpdatePrintingPointDto } from './dto/update-printing-point.dto';
import { AuthGuard } from '../../auth/auth.guard';
import { RequirePermissionGuard } from '../../auth/require-permission.guard';
import { RequirePermissions } from '../../auth/decorators/require-permissions.decorator';

@ApiTags('Printing Point')
@ApiBearerAuth()
@Controller('printing-point')
@UseGuards(AuthGuard, RequirePermissionGuard)
export class PrintingPointController {
  constructor(private readonly printingPointService: PrintingPointService) {}

  @Post()
  @RequirePermissions('PRINTING_POINT_WRITE')
  @ApiOperation({ summary: 'Create a new printing point' })
  @ApiResponse({
    status: 201,
    description: 'The printing point has been successfully created.',
  })
  @ApiResponse({ status: 404, description: 'Varsity not found.' })
  @ApiResponse({
    status: 409,
    description: 'Printing point name already exists.',
  })
  create(@Body() createPrintingPointDto: CreatePrintingPointDto) {
    return this.printingPointService.create(createPrintingPointDto);
  }

  @Get()
  @RequirePermissions('PRINTING_POINT_READ')
  @ApiOperation({ summary: 'Get all printing points' })
  @ApiResponse({ status: 200, description: 'List of printing points.' })
  findAll() {
    return this.printingPointService.findAll();
  }

  @Get(':id')
  @RequirePermissions('PRINTING_POINT_READ')
  @ApiOperation({ summary: 'Get a printing point by ID' })
  @ApiResponse({ status: 200, description: 'The printing point details.' })
  @ApiResponse({ status: 404, description: 'Printing point not found.' })
  findOne(@Param('id', ParseIntPipe) id: number) {
    return this.printingPointService.findOne(id);
  }

  @Patch(':id')
  @RequirePermissions('PRINTING_POINT_WRITE')
  @ApiOperation({ summary: 'Update a printing point' })
  @ApiResponse({
    status: 200,
    description: 'The printing point has been successfully updated.',
  })
  @ApiResponse({
    status: 404,
    description: 'Printing point or Varsity not found.',
  })
  @ApiResponse({
    status: 409,
    description: 'New printing point name already exists.',
  })
  update(
    @Param('id', ParseIntPipe) id: number,
    @Body() updatePrintingPointDto: UpdatePrintingPointDto,
  ) {
    return this.printingPointService.update(id, updatePrintingPointDto);
  }

  @Delete(':id')
  @RequirePermissions('PRINTING_POINT_WRITE')
  @ApiOperation({ summary: 'Delete a printing point' })
  @ApiResponse({
    status: 200,
    description: 'The printing point has been successfully deleted.',
  })
  @ApiResponse({ status: 404, description: 'Printing point not found.' })
  remove(@Param('id', ParseIntPipe) id: number) {
    return this.printingPointService.remove(id);
  }
}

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
import { VarsityService } from './varsity.service';
import { CreateVarsityDto } from './dto/create-varsity.dto';
import { UpdateVarsityDto } from './dto/update-varsity.dto';
import { AuthGuard } from '../../auth/auth.guard';
import { RequirePermissionGuard } from '../../auth/require-permission.guard';
import { RequirePermissions } from '../../auth/decorators/require-permissions.decorator';
import { Public } from 'src/auth/decorators/public-route.decorator';

@ApiTags('Varsity')
@ApiBearerAuth()
@Controller('varsity')
@UseGuards(AuthGuard, RequirePermissionGuard)
export class VarsityController {
  constructor(private readonly varsityService: VarsityService) {}

  @Post()
  @RequirePermissions('VARSITY_WRITE')
  @ApiOperation({ summary: 'Create a new varsity' })
  @ApiResponse({
    status: 201,
    description: 'The varsity has been successfully created.',
  })
  @ApiResponse({ status: 409, description: 'Varsity name already exists.' })
  create(@Body() createVarsityDto: CreateVarsityDto) {
    return this.varsityService.create(createVarsityDto);
  }

  @Get()
  @ApiOperation({ summary: 'Get all varsities' })
  @ApiResponse({ status: 200, description: 'List of varsities.' })
  @Public()
  findAll() {
    return this.varsityService.findAll();
  }

  @Get(':id')
  @RequirePermissions('VARSITY_READ')
  @ApiOperation({ summary: 'Get a varsity by ID' })
  @ApiResponse({ status: 200, description: 'The varsity details.' })
  @ApiResponse({ status: 404, description: 'Varsity not found.' })
  findOne(@Param('id', ParseIntPipe) id: number) {
    return this.varsityService.findOne(id);
  }

  @Patch(':id')
  @RequirePermissions('VARSITY_WRITE')
  @ApiOperation({ summary: 'Update a varsity' })
  @ApiResponse({
    status: 200,
    description: 'The varsity has been successfully updated.',
  })
  @ApiResponse({ status: 404, description: 'Varsity not found.' })
  @ApiResponse({ status: 409, description: 'New varsity name already exists.' })
  update(@Param('id', ParseIntPipe) id: number, @Body() updateVarsityDto: UpdateVarsityDto) {
    return this.varsityService.update(id, updateVarsityDto);
  }

  @Delete(':id')
  @RequirePermissions('VARSITY_WRITE')
  @ApiOperation({ summary: 'Delete a varsity' })
  @ApiResponse({
    status: 200,
    description: 'The varsity has been successfully deleted.',
  })
  @ApiResponse({ status: 404, description: 'Varsity not found.' })
  remove(@Param('id', ParseIntPipe) id: number) {
    return this.varsityService.remove(id);
  }
}

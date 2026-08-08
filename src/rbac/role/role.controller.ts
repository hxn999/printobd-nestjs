import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Query,
  UseGuards,
} from '@nestjs/common';
import { RoleService } from './role.service';
import { CreateRoleDto } from './dto/create-role.dto';
import { UpdateRoleDto } from './dto/update-role.dto';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import { AuthGuard } from '../../auth/auth.guard';
import { RequirePermissionGuard } from '../../auth/require-permission.guard';
import { RequirePermissions } from '../../auth/decorators/require-permissions.decorator';

import {
  ApiTags,
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
} from '@nestjs/swagger';

@ApiTags('Role')
@ApiBearerAuth()
@Controller('role')
@UseGuards(AuthGuard, RequirePermissionGuard)
export class RoleController {
  constructor(private readonly roleService: RoleService) {}

  @Post()
  @RequirePermissions('ROLE_WRITE')
  create(@Body() createRoleDto: CreateRoleDto) {
    return this.roleService.create(createRoleDto);
  }

  @Get()
  @RequirePermissions('ROLE_READ')
  findAll(@Query() query: PaginationQueryDto) {
    return this.roleService.findAll(query);
  }

  @Get(':name')
  @RequirePermissions('ROLE_READ')
  findOne(@Param('name') name: string) {
    return this.roleService.findOne(name);
  }

  @Patch(':name')
  @RequirePermissions('ROLE_WRITE')
  update(@Param('name') name: string, @Body() updateRoleDto: UpdateRoleDto) {
    return this.roleService.update(name, updateRoleDto);
  }

  @Delete(':name')
  @RequirePermissions('ROLE_WRITE')
  remove(@Param('name') name: string) {
    return this.roleService.remove(name);
  }
}

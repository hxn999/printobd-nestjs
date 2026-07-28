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
  ParseIntPipe,
  Logger,
} from '@nestjs/common';
import { UserService } from './user.service';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { UpdateUserStatusDto } from './dto/update-user-status.dto';
import { AdminResetPasswordDto } from './dto/admin-reset-password.dto';
import { UserQueryDto } from './dto/user-query.dto';
import { AuthGuard } from '../auth/auth.guard';
import { RequirePermissionGuard } from '../auth/require-permission.guard';
import { RequirePermissions } from '../auth/decorators/require-permissions.decorator';

import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
} from '@nestjs/swagger';

@ApiTags('User')
@ApiBearerAuth()
@Controller('user')
@UseGuards(AuthGuard, RequirePermissionGuard)
export class UserController {
  private readonly logger = new Logger(UserController.name);

  constructor(private readonly userService: UserService) {}

  @Post()
  @RequirePermissions('US_W')
  create(@Body() createUserDto: CreateUserDto) {
    return this.userService.create(createUserDto);
  }

  @Get()
  @RequirePermissions('US_R')
  findAll(@Query() query: UserQueryDto) {
    return this.userService.findAll(query);
  }

  @Get(':id')
  @RequirePermissions('US_R')
  findOne(@Param('id', ParseIntPipe) id: number) {
    return this.userService.findOne(id);
  }

  @Patch(':id')
  @RequirePermissions('US_W')
  update(@Param('id', ParseIntPipe) id: number, @Body() updateUserDto: UpdateUserDto) {
    return this.userService.update(id, updateUserDto);
  }

  @Delete(':id')
  @RequirePermissions('US_W')
  remove(@Param('id', ParseIntPipe) id: number) {
    return this.userService.remove(id);
  }

  // #31: activation/deactivation and admin password resets each get their own
  // audited endpoint instead of riding along on the general PATCH.
  @Patch(':id/status')
  @RequirePermissions('US_W')
  updateStatus(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateUserStatusDto,
  ) {
    this.logger.warn(`User ${id} isActive set to ${dto.isActive}`);
    return this.userService.updateStatus(id, dto.isActive);
  }

  @Patch(':id/password')
  @RequirePermissions('US_W')
  adminResetPassword(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: AdminResetPasswordDto,
  ) {
    this.logger.warn(`Password admin-reset for user ${id}`);
    return this.userService.adminResetPassword(id, dto.newPassword);
  }
}

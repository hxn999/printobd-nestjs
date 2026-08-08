import {
  Body,
  Controller,
  Get,
  Post,
  Param,
  ParseIntPipe,
  Delete,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { FileProcessService } from './file-process.service';
import { FileProcessStatusDto } from './dto/file-process-status.dto';
import { AuthGuard } from 'src/auth/auth.guard';
import { PublicAuthGuard } from 'src/auth/public-auth.guard';
import { RequirePermissionGuard } from 'src/auth/require-permission.guard';
import { RequirePermissions } from 'src/auth/decorators/require-permissions.decorator';
import { Owner } from 'src/common/decorators/owner.decorator';
import { OwnerContext } from 'src/common/owner-context';
import { multerConfig } from 'src/lib/multer';

/**
 * Uploads hold customer documents, so nothing here is unauthenticated and
 * nothing here is unscoped.
 *
 * `PublicAuthGuard` populates `request.user` when a valid JWT cookie is present
 * and lets guests through — the service then refuses any caller that turns out
 * to carry neither a userId nor an anonId, so "guest allowed" never means
 * "identity optional".
 */
@Controller('file-process')
export class FileProcessController {
  constructor(private readonly fileProcessService: FileProcessService) {}

  // `multerConfig` is passed explicitly: it existed but was never wired, so until
  // now the endpoint had no size limit and no type filter at all.
  @Post()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @UseGuards(PublicAuthGuard)
  @UseInterceptors(FileInterceptor('file', multerConfig))
  create(
    @UploadedFile() file: Express.Multer.File,
    @Owner() owner: OwnerContext,
  ) {
    return this.fileProcessService.create(file, owner);
  }

  /**
   * Cross-tenant listing. Administrative: this is the endpoint that used to be
   * an unauthenticated dump of every customer's document URLs.
   */
  @Get()
  @UseGuards(AuthGuard, RequirePermissionGuard)
  @RequirePermissions('FILE_PROCESS_READ')
  findAll(@Query('page') page: number = 1, @Query('limit') limit: number = 10) {
    return this.fileProcessService.findAll(+page, +limit);
  }

  /** The caller's own uploads — the listing a normal client actually wants. */
  @Get('mine')
  @UseGuards(PublicAuthGuard)
  findMine(
    @Owner() owner: OwnerContext,
    @Query('page') page: number = 1,
    @Query('limit') limit: number = 10,
  ) {
    return this.fileProcessService.findMine(owner, +page, +limit);
  }

  @Get(':id')
  @UseGuards(PublicAuthGuard)
  findOne(
    @Param('id', ParseIntPipe) id: number,
    @Owner() owner: OwnerContext,
  ) {
    return this.fileProcessService.findOne(id, owner);
  }

  /**
   * Mints a presigned, minutes-long download URL. Replaces the permanent public
   * `fileUrl` that used to be handed out at upload time. Also the access path for
   * the printer operating a paid order — see FileProcessService.getDownloadUrl.
   */
  @Get(':id/download-url')
  @UseGuards(PublicAuthGuard)
  getDownloadUrl(
    @Param('id', ParseIntPipe) id: number,
    @Owner() owner: OwnerContext,
  ) {
    return this.fileProcessService.getDownloadUrl(id, owner);
  }

  @Delete(':id')
  @UseGuards(PublicAuthGuard)
  remove(@Param('id', ParseIntPipe) id: number, @Owner() owner: OwnerContext) {
    return this.fileProcessService.remove(id, owner);
  }

  /**
   * Status poll for a batch of ids. Owner-scoped, so it can no longer be used to
   * enumerate the table by walking id ranges.
   */
  @Post('status')
  @UseGuards(PublicAuthGuard)
  getStatus(@Body() dto: FileProcessStatusDto, @Owner() owner: OwnerContext) {
    return this.fileProcessService.findManyByIds(dto.fileProcessIds, owner);
  }
}

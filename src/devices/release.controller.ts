import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from 'src/auth/auth.guard';
import { RequirePermissionGuard } from 'src/auth/require-permission.guard';
import { RequirePermissions } from 'src/auth/decorators/require-permissions.decorator';
import { PaginationQueryDto } from 'src/common/dto/pagination-query.dto';
import { ReleaseService } from './release.service';
import { RegisterReleaseDto } from './dto/register-release.dto';
import { PromoteReleaseDto } from './dto/promote-release.dto';
import { ReleaseRegistryTokenGuard } from './release-registry-token.guard';

/**
 * Software distribution for the fleet. No device ever calls these.
 *
 * The two routes deliberately use two different credentials. Registration is
 * CI's, on every build; promotion is a person's, and decides which code
 * unattended machines run next. Splitting them is what stops "anyone who can
 * push a branch" from also meaning "anyone who can ship to every shop".
 *
 * Only registration is CSRF-exempt (see common/csrf.ts), because it carries no
 * ambient browser credential — it authenticates with a bearer token, so there
 * is no cookie for a cross-site request to ride on. Promotion is
 * cookie-authenticated and deliberately is NOT exempt: an admin visiting a
 * hostile page must not be able to ship a release to the fleet by accident.
 * The read route below needs no token at all; CSRF does not apply to GET.
 */
@Controller('devices/releases')
export class ReleaseController {
  constructor(private readonly releaseService: ReleaseService) {}

  /**
   * List registered releases with what each one is currently set to.
   *
   * `RELEASE_READ` rather than `RELEASE_WRITE`: seeing which build is on which
   * channel is not the same authority as deciding it, and the dashboard's
   * release table should be readable by people who cannot ship. The permission
   * has been seeded since the module was written and guarded nothing until
   * this route existed.
   */
  @Get()
  @UseGuards(AuthGuard, RequirePermissionGuard)
  @RequirePermissions('RELEASE_READ')
  findAll(@Query() query: PaginationQueryDto) {
    return this.releaseService.findAll(query);
  }

  /**
   * Register a build. Always lands in channel "none", invisible to every
   * device. 409 if the version exists with different artifacts — a release is
   * immutable once registered.
   */
  @Post()
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(ReleaseRegistryTokenGuard)
  register(@Body() dto: RegisterReleaseDto) {
    return this.releaseService.register(dto);
  }

  /**
   * Promote a release to a channel and rollout percentage.
   *
   * `RELEASE_WRITE` is closer to deploy access than to a data permission, and
   * the CI token cannot satisfy it — that separation is the entire point of
   * having two routes.
   */
  @Patch(':version')
  @UseGuards(AuthGuard, RequirePermissionGuard)
  @RequirePermissions('RELEASE_WRITE')
  promote(@Param('version') version: string, @Body() dto: PromoteReleaseDto) {
    return this.releaseService.promote(version, dto);
  }
}

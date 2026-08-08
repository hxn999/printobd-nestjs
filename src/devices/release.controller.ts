import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from 'src/auth/auth.guard';
import { RequirePermissionGuard } from 'src/auth/require-permission.guard';
import { RequirePermissions } from 'src/auth/decorators/require-permissions.decorator';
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
 * Both are CSRF-exempt (see common/csrf.ts) because neither carries an ambient
 * browser credential: the registration route authenticates with a bearer token,
 * and there is no cookie for a cross-site request to ride on.
 */
@Controller('devices/releases')
export class ReleaseController {
  constructor(private readonly releaseService: ReleaseService) {}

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

import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { FeedbackService } from './feedback.service';
import { CreateFeedbackDto } from './dto/create-feedback.dto';
import { ListFeedbackDto } from './dto/list-feedback.dto';
import { AuthGuard } from 'src/auth/auth.guard';
import { PublicAuthGuard } from 'src/auth/public-auth.guard';
import { RequirePermissionGuard } from 'src/auth/require-permission.guard';
import { RequirePermissions } from 'src/auth/decorators/require-permissions.decorator';
import { Owner } from 'src/common/decorators/owner.decorator';
import { OwnerContext } from 'src/common/owner-context';

/**
 * What customers say about their prints.
 *
 * The write side is as open as the order side is — `PublicAuthGuard`, so a guest
 * who ordered with nothing but the session cookie can still answer, since that
 * is a large share of the people whose experience we are asking about. Identity
 * still comes from `@Owner()` and is never read from the body; it decides which
 * order the row attaches to, and a caller with no identity at all still gets to
 * submit, just without one.
 *
 * The read side is the opposite: cross-tenant, every customer's words, behind
 * `FEEDBACK_READ`.
 */
@ApiTags('Feedback')
@Controller('feedback')
export class FeedbackController {
  constructor(private readonly feedbackService: FeedbackService) {}

  /**
   * POST /feedback
   *
   * Tighter than the global 100/min: this is an unauthenticated write that
   * stores caller-supplied text, and nobody has a legitimate reason to submit
   * ten times a minute. Note that CSRF applies as it does to every write, so the
   * client needs a token from GET /csrf-token first.
   */
  @Post()
  @UseGuards(PublicAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Submit feedback, optionally about a given order' })
  @ApiResponse({ status: 201, description: 'The stored feedback.' })
  @ApiResponse({
    status: 404,
    description: 'The given printOrderId is not one the caller owns.',
  })
  create(@Body() dto: CreateFeedbackDto, @Owner() owner: OwnerContext) {
    return this.feedbackService.create(dto, owner);
  }

  /** Cross-tenant listing. Administrative — every customer's feedback. */
  @Get()
  @UseGuards(AuthGuard, RequirePermissionGuard)
  @RequirePermissions('FEEDBACK_READ')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List feedback, newest first' })
  findAll(@Query() query: ListFeedbackDto) {
    return this.feedbackService.findAll(query);
  }

  /**
   * Ratings and tag counts across the whole table — the reason the follow-up
   * multi-select exists at all.
   *
   * There is no `:id` route on this controller to shadow it. If one is ever
   * added, it goes below this handler.
   */
  @Get('summary')
  @UseGuards(AuthGuard, RequirePermissionGuard)
  @RequirePermissions('FEEDBACK_READ')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Average rating, ratings histogram and tag counts' })
  summary() {
    return this.feedbackService.summary();
  }
}

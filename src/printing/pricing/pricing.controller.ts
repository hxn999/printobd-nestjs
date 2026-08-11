import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { PricingService } from './pricing.service';
import { CreateRateCardDto } from './dto/create-rate-card.dto';
import { UpdateRateCardDto } from './dto/update-rate-card.dto';
import { AuthGuard } from 'src/auth/auth.guard';
import { PublicAuthGuard } from 'src/auth/public-auth.guard';
import { RequirePermissionGuard } from 'src/auth/require-permission.guard';
import { RequirePermissions } from 'src/auth/decorators/require-permissions.decorator';
import { PaginationQueryDto } from 'src/common/dto/pagination-query.dto';

/**
 * What a print costs, as data rather than a deploy.
 *
 * The split here is deliberate: reading the *active* card is open, because a
 * customer is entitled to know the price before they upload anything, and the
 * public projection carries prices only — never `note` or `createdById`.
 * Everything that can change a price sits behind `PRICING_WRITE`, which is
 * closer to deploy access than to a data permission: it decides what every
 * subsequent customer is charged.
 */
@ApiTags('Pricing')
@Controller('pricing')
export class PricingController {
  constructor(private readonly pricingService: PricingService) {}

  /**
   * The prices in force right now. Public — `PublicAuthGuard` rather than no
   * guard at all, so the route still participates in the normal identity
   * pipeline and a signed-in caller is recognised as one.
   */
  @Get('rate-card')
  @UseGuards(PublicAuthGuard)
  @ApiOperation({ summary: 'Get the active rate card (public)' })
  @ApiResponse({ status: 200, description: 'The active rate card.' })
  @ApiResponse({ status: 503, description: 'No rate card is active.' })
  getActive() {
    return this.pricingService.getActiveCardPublic();
  }

  @Get('rate-cards')
  @UseGuards(AuthGuard, RequirePermissionGuard)
  @RequirePermissions('PRICING_READ')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List every rate card, newest first' })
  findAll(@Query() query: PaginationQueryDto) {
    return this.pricingService.findAll(query.page, query.limit);
  }

  @Get('rate-cards/:id')
  @UseGuards(AuthGuard, RequirePermissionGuard)
  @RequirePermissions('PRICING_READ')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get one rate card, including its full grid' })
  @ApiResponse({ status: 404, description: 'Rate card not found.' })
  findOne(@Param('id', ParseIntPipe) id: number) {
    return this.pricingService.findOne(id);
  }

  /**
   * Creates a draft. A draft charges nobody — `activate` is the only route that
   * changes what customers pay.
   */
  @Post('rate-cards')
  @UseGuards(AuthGuard, RequirePermissionGuard)
  @RequirePermissions('PRICING_WRITE')
  @ApiBearerAuth()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a draft rate card, optionally cloning one' })
  @ApiResponse({ status: 201, description: 'The draft rate card.' })
  @ApiResponse({ status: 400, description: 'Incomplete or duplicated rates.' })
  create(@Body() dto: CreateRateCardDto, @Req() req: Request) {
    // From the verified session, never the body — the same rule every other
    // controller here follows for ownership fields.
    return this.pricingService.createDraft(dto, (req as any).user?.id);
  }

  @Patch('rate-cards/:id')
  @UseGuards(AuthGuard, RequirePermissionGuard)
  @RequirePermissions('PRICING_WRITE')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Edit a draft (partial rate grid is fine)' })
  @ApiResponse({
    status: 409,
    description: 'Card has been activated and is immutable.',
  })
  update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateRateCardDto,
  ) {
    return this.pricingService.updateDraft(id, dto);
  }

  /** Publishes a draft. From here on it prices every new order. */
  @Post('rate-cards/:id/activate')
  @UseGuards(AuthGuard, RequirePermissionGuard)
  @RequirePermissions('PRICING_WRITE')
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Activate a rate card, standing down the current one',
  })
  @ApiResponse({ status: 400, description: 'The card cannot price every job.' })
  activate(@Param('id', ParseIntPipe) id: number) {
    return this.pricingService.activate(id);
  }

  @Delete('rate-cards/:id')
  @UseGuards(AuthGuard, RequirePermissionGuard)
  @RequirePermissions('PRICING_WRITE')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Delete a draft rate card' })
  @ApiResponse({
    status: 409,
    description: 'Card has been activated and is immutable.',
  })
  remove(@Param('id', ParseIntPipe) id: number) {
    return this.pricingService.removeDraft(id);
  }
}

import {
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Query,
  UseGuards,
} from '@nestjs/common';
import { PrintService } from './print.service';
import { AuthGuard } from 'src/auth/auth.guard';
import { PublicAuthGuard } from 'src/auth/public-auth.guard';
import { RequirePermissionGuard } from 'src/auth/require-permission.guard';
import { RequirePermissions } from 'src/auth/decorators/require-permissions.decorator';
import { Owner } from 'src/common/decorators/owner.decorator';
import { OwnerContext } from 'src/common/owner-context';

/**
 * A print holds the settings, the price and the document link for one file in an
 * order, so nothing here is unauthenticated and nothing here is unscoped.
 *
 * Prints are only ever created and destroyed with their parent order
 * (PrintOrderService.create), which is why this controller is read-only: a
 * standalone POST/PATCH/DELETE would let a caller alter or remove a line item —
 * and therefore the price — of an order that may already be paid. The generated
 * `create`/`update`/`remove` stubs that used to sit here returned placeholder
 * strings and are gone rather than guarded.
 */
@Controller('print')
export class PrintController {
  constructor(private readonly printService: PrintService) {}

  /** Cross-tenant listing. Administrative — every customer's line items. */
  @Get()
  @UseGuards(AuthGuard, RequirePermissionGuard)
  @RequirePermissions('PRINT_READ')
  findAll(@Query('page') page: number = 1, @Query('limit') limit: number = 10) {
    return this.printService.findAll(+page, +limit);
  }

  /** The caller's own prints — the listing a normal client actually wants. */
  @Get('mine')
  @UseGuards(PublicAuthGuard)
  findMine(
    @Owner() owner: OwnerContext,
    @Query('page') page: number = 1,
    @Query('limit') limit: number = 10,
  ) {
    return this.printService.findMine(owner, +page, +limit);
  }

  @Get(':id')
  @UseGuards(PublicAuthGuard)
  findOne(@Param('id', ParseIntPipe) id: number, @Owner() owner: OwnerContext) {
    return this.printService.findOne(id, owner);
  }
}

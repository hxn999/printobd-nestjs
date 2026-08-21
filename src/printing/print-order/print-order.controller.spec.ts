import { Test, TestingModule } from '@nestjs/testing';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { PrintOrderController } from './print-order.controller';
import { PrintOrderService } from './print-order.service';
import { AuthGuard } from 'src/auth/auth.guard';
import { PublicAuthGuard } from 'src/auth/public-auth.guard';
import { RequirePermissionGuard } from 'src/auth/require-permission.guard';
import { PERMISSIONS_KEY } from 'src/auth/decorators/require-permissions.decorator';
import { autoMock } from '../../test/auto-mock';

describe('PrintOrderController', () => {
  let controller: PrintOrderController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [PrintOrderController],
      providers: [PrintOrderService],
    })
      .useMocker(autoMock)
      .compile();

    controller = module.get<PrintOrderController>(PrintOrderController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  /**
   * docs/hardening-plan.md #7: `findAll`, `findOne` and the `?anonId=` listing
   * shipped with no guard at all. Enumerating the handlers off the prototype
   * means a *newly added* unguarded route fails this test rather than sliding in.
   */
  describe('every route is guarded', () => {
    const handlers = Object.getOwnPropertyNames(
      PrintOrderController.prototype,
    ).filter((name) => name !== 'constructor');

    it('has the routes under test and no others', () => {
      expect(handlers.sort()).toEqual([
        'cancel',
        'create',
        'findAll',
        'findMine',
        'findOne',
        'findOneForAdmin',
        'findPrinterOrders',
        'reportProgress',
        'updateStatus',
      ]);
    });

    it.each(handlers)('%s declares at least one guard', (name) => {
      const guards = Reflect.getMetadata(
        GUARDS_METADATA,
        PrintOrderController.prototype[name],
      );
      expect(guards?.length).toBeGreaterThan(0);
    });

    it('the cross-tenant listing needs a permission, not just a session', () => {
      const guards = Reflect.getMetadata(
        GUARDS_METADATA,
        PrintOrderController.prototype.findAll,
      );
      expect(guards).toEqual([AuthGuard, RequirePermissionGuard]);
      expect(
        Reflect.getMetadata(
          PERMISSIONS_KEY,
          PrintOrderController.prototype.findAll,
        ),
      ).toEqual(['PRINT_ORDER_READ']);
    });

    /**
     * The cross-tenant *detail* route, and the one that returns pricing inputs
     * — per-page ink coverage and the rate grid behind a charge. It sits one
     * character away from the owner-scoped `GET /:id`, so it is asserted
     * separately rather than trusted to the blanket "declares a guard" case.
     */
    it('the cross-tenant detail route needs a permission too', () => {
      const guards = Reflect.getMetadata(
        GUARDS_METADATA,
        PrintOrderController.prototype.findOneForAdmin,
      );
      expect(guards).toEqual([AuthGuard, RequirePermissionGuard]);
      expect(
        Reflect.getMetadata(
          PERMISSIONS_KEY,
          PrintOrderController.prototype.findOneForAdmin,
        ),
      ).toEqual(['PRINT_ORDER_READ']);
    });

    it.each(['create', 'findMine', 'findOne'])(
      '%s is owner-scoped behind PublicAuthGuard',
      (name) => {
        const guards = Reflect.getMetadata(
          GUARDS_METADATA,
          PrintOrderController.prototype[name],
        );
        expect(guards).toEqual([PublicAuthGuard]);
      },
    );

    it.each(['findPrinterOrders', 'updateStatus'])(
      '%s requires a real session',
      (name) => {
        const guards = Reflect.getMetadata(
          GUARDS_METADATA,
          PrintOrderController.prototype[name],
        );
        expect(guards).toEqual([AuthGuard]);
      },
    );
  });
});

import { Test, TestingModule } from '@nestjs/testing';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { PrintController } from './print.controller';
import { PrintService } from './print.service';
import { AuthGuard } from 'src/auth/auth.guard';
import { PublicAuthGuard } from 'src/auth/public-auth.guard';
import { RequirePermissionGuard } from 'src/auth/require-permission.guard';
import { PERMISSIONS_KEY } from 'src/auth/decorators/require-permissions.decorator';
import { autoMock } from '../../test/auto-mock';

describe('PrintController', () => {
  let controller: PrintController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [PrintController],
      providers: [PrintService],
    })
      .useMocker(autoMock)
      .compile();

    controller = module.get<PrintController>(PrintController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  /**
   * docs/hardening-plan.md #4: this controller shipped with no guard on any
   * route. Enumerating the handlers off the prototype means a *newly added*
   * unguarded route fails this test rather than sliding in unnoticed.
   */
  describe('every route is guarded', () => {
    const handlers = Object.getOwnPropertyNames(
      PrintController.prototype,
    ).filter((name) => name !== 'constructor');

    it('has the routes under test and no others', () => {
      expect(handlers.sort()).toEqual(['findAll', 'findMine', 'findOne']);
    });

    it.each(handlers)('%s declares at least one guard', (name) => {
      const guards = Reflect.getMetadata(
        GUARDS_METADATA,
        PrintController.prototype[name],
      );
      expect(guards?.length).toBeGreaterThan(0);
    });

    it('the cross-tenant listing needs a permission, not just a session', () => {
      const guards = Reflect.getMetadata(
        GUARDS_METADATA,
        PrintController.prototype.findAll,
      );
      expect(guards).toEqual([AuthGuard, RequirePermissionGuard]);
      expect(
        Reflect.getMetadata(
          PERMISSIONS_KEY,
          PrintController.prototype.findAll,
        ),
      ).toEqual(['PRINT_READ']);
    });

    it.each(['findMine', 'findOne'])(
      '%s is owner-scoped behind PublicAuthGuard',
      (name) => {
        const guards = Reflect.getMetadata(
          GUARDS_METADATA,
          PrintController.prototype[name],
        );
        expect(guards).toEqual([PublicAuthGuard]);
      },
    );
  });
});

import { PERMISSIONS_KEY } from '../../auth/decorators/require-permissions.decorator';
import { PrintingPointController } from '../../location/printing-point/printing-point.controller';
import { VarsityController } from '../../location/varsity/varsity.controller';
import { PrinterController } from '../../printer/printer.controller';
import { FileProcessController } from '../../printing/file-process/file-process.controller';
import { PrintController } from '../../printing/print/print.controller';
import { PrintOrderController } from '../../printing/print-order/print-order.controller';
import { FeedbackController } from '../../printing/feedback/feedback.controller';
import { PermissionController } from './permission.controller';
import { RoleController } from '../role/role.controller';
import { UserController } from '../../user/user.controller';

/**
 * hardening-plan #21: PermissionController guarded its routes with PRINTER_READ/PRINTER_WRITE
 * — the same codes PrinterController uses — so anyone granted printer
 * management could also mint or delete permissions. This walks every
 * guarded route on every controller and fails as soon as a code is declared
 * on more than one of them, so the collision (or a new one like it) can't
 * ship unnoticed.
 */
describe('permission codes are unique across controllers', () => {
  const controllers = [
    PrintingPointController,
    VarsityController,
    PrinterController,
    FileProcessController,
    PrintController,
    PrintOrderController,
    FeedbackController,
    PermissionController,
    RoleController,
    UserController,
  ];

  it('maps every declared permission code to exactly one controller', () => {
    const owners = new Map<string, string>();

    for (const controller of controllers) {
      const handlers = Object.getOwnPropertyNames(
        controller.prototype,
      ).filter((name) => name !== 'constructor');

      for (const name of handlers) {
        const codes: string[] | undefined = Reflect.getMetadata(
          PERMISSIONS_KEY,
          controller.prototype[name],
        );
        if (!codes) continue;

        for (const code of codes) {
          const existingOwner = owners.get(code);
          if (existingOwner && existingOwner !== controller.name) {
            throw new Error(
              `Permission code "${code}" is declared on both ` +
                `${existingOwner} and ${controller.name} — grant it via one ` +
                `and the other loses access, or rename one of them.`,
            );
          }
          owners.set(code, controller.name);
        }
      }
    }

    // Sanity check that the scan actually found something, so a refactor
    // that empties `controllers` above can't make this pass vacuously.
    expect(owners.size).toBeGreaterThan(0);
  });

  it('PermissionController no longer shares PrinterController\'s codes', () => {
    const permissionCodes = new Set<string>();
    for (const name of Object.getOwnPropertyNames(
      PermissionController.prototype,
    )) {
      const codes: string[] | undefined = Reflect.getMetadata(
        PERMISSIONS_KEY,
        PermissionController.prototype[name],
      );
      codes?.forEach((c) => permissionCodes.add(c));
    }

    expect([...permissionCodes]).toEqual(
      expect.arrayContaining(['PERMISSION_READ', 'PERMISSION_WRITE']),
    );
    expect(permissionCodes.has('PRINTER_READ')).toBe(false);
    expect(permissionCodes.has('PRINTER_WRITE')).toBe(false);
  });
});

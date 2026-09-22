import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { R2Module } from 'src/r2/r2.module';
import { AuthModule } from 'src/auth/auth.module';
import { DeviceController } from './device.controller';
import { ReleaseController } from './release.controller';
import { DeviceIdentityService } from './device-identity.service';
import { DeviceInventoryService } from './device-inventory.service';
import { DeviceLogService } from './device-log.service';
import { CheckInService } from './check-in.service';
import { UpdateResultService } from './update-result.service';
import { PrinterStateService } from './printer-state.service';
import { ReleaseService } from './release.service';
import { ReleaseRegistryTokenGuard } from './release-registry-token.guard';

/**
 * Everything the print client's unattended machines talk to: fleet inventory,
 * log ingestion, the update manifest, and the release registry behind it.
 *
 * `R2Module` is imported for artifact presigning only — release binaries live
 * under a `releases/` prefix in the same private bucket as customer documents,
 * and are reached the same way, by a short-lived signed URL minted for a caller
 * whose entitlement was already decided.
 */
@Module({
  imports: [PrismaModule, R2Module, AuthModule],
  controllers: [DeviceController, ReleaseController],
  providers: [
    DeviceIdentityService,
    DeviceInventoryService,
    DeviceLogService,
    CheckInService,
    UpdateResultService,
    PrinterStateService,
    ReleaseService,
    ReleaseRegistryTokenGuard,
  ],
  exports: [DeviceIdentityService],
})
export class DevicesModule {}

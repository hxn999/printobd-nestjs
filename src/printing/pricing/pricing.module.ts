import { Module } from '@nestjs/common';
import { PricingService } from './pricing.service';
import { PricingController } from './pricing.controller';
import { PrismaModule } from 'src/prisma/prisma.module';
import { AuthModule } from 'src/auth/auth.module';

@Module({
  imports: [PrismaModule, AuthModule],
  controllers: [PricingController],
  providers: [PricingService],
  // PrintOrderModule prices orders through this service; nothing else may read
  // the rate card directly, so the resolved-card shape has exactly one builder.
  exports: [PricingService],
})
export class PricingModule {}

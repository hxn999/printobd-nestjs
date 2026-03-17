import { Module } from '@nestjs/common';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { PrismaModule } from '../prisma/prisma.module';
import { AuthModule } from '../auth/auth.module';
import { SSLCommerzProvider } from './sslcommerz.provider';

@Module({
  imports: [
    PrismaModule,
    AuthModule,
  ],
  controllers: [PaymentsController],
  providers: [PaymentsService, SSLCommerzProvider],
  exports: [PaymentsService]
})
export class PaymentsModule {}

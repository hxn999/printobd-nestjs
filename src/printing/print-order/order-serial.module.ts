import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { OrderSerialService } from './order-serial.service';

/**
 * Deliberately tiny and dependency-free beyond Prisma, so PaymentsModule can
 * import it without reaching PrintOrderModule — which imports PaymentsModule.
 */
@Module({
  imports: [PrismaModule],
  providers: [OrderSerialService],
  exports: [OrderSerialService],
})
export class OrderSerialModule {}

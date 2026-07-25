import { Module } from '@nestjs/common';
import { VarsityService } from './varsity.service';
import { VarsityController } from './varsity.controller';
import { PrismaModule } from 'src/prisma/prisma.module';

@Module({
  controllers: [VarsityController],
  providers: [VarsityService],
  imports: [PrismaModule],
})
export class VarsityModule {}

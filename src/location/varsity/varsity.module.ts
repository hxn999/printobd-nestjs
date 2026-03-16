import { Module } from '@nestjs/common';
import { VarsityService } from './varsity.service';
import { VarsityController } from './varsity.controller';

@Module({
  controllers: [VarsityController],
  providers: [VarsityService],
})
export class VarsityModule {}

import { Module } from '@nestjs/common';
import { FeedbackService } from './feedback.service';
import { FeedbackController } from './feedback.controller';
import { PrismaModule } from 'src/prisma/prisma.module';
import { AuthModule } from 'src/auth/auth.module';

/**
 * AuthModule because both guards on the controller resolve identity through
 * JwtService and PermissionsCacheService.
 *
 * Note what is *not* here: `feedback` is deliberately absent from
 * GUEST_SESSION_ROUTES. That list decides which routes may mint a guest cookie,
 * and its rule is that a route enterable without cookies must never appear on
 * it. Reading an existing cookie needs no entry, and a caller arriving with none
 * has no orders for a freshly minted identity to find.
 */
@Module({
  imports: [PrismaModule, AuthModule],
  controllers: [FeedbackController],
  providers: [FeedbackService],
})
export class FeedbackModule {}

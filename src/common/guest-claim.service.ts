import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Transfers what a guest owns to the account they just signed in to.
 *
 * Without this, signing in *hides* your own work. Ownership is stamped once, at
 * create time (`PrintOrderService.ownershipToStamp`), and every read filters on
 * `userId` the moment one is present — so an order placed as a guest carries
 * `userId: null` forever and stops matching the instant its owner authenticates.
 * That is not a corner case: on the dev database every order ever placed was a
 * guest order, and the "Your Recent Prints" page was empty for every signed-in
 * user by construction.
 *
 * WHAT THIS TRUSTS. `anonId` is a cookie, so it is client-settable, and claiming
 * converts "hold this value and you can read those orders" into "hold this value
 * and you own them permanently". That is a real widening and it is the reason
 * this is a deliberate, named step rather than a quiet `updateMany` inside
 * login. It is an acceptable trade for the same reason guest checkout is
 * everywhere: the value is 256 bits of CSPRNG in an httpOnly cookie
 * (`common/guest-session.ts`), so producing someone else's is not something you
 * do by guessing — you do it by already having stolen their cookie, at which
 * point you could read the orders anyway.
 *
 * WHAT IT WILL NOT DO. Only rows still carrying `userId: null` are claimed, so
 * an order already owned by an account can never be moved to another one. That
 * clause is load-bearing: without it, a stale `anonId` could reassign orders
 * that were claimed by a different user minutes earlier.
 */
@Injectable()
export class GuestClaimService {
  private readonly logger = new Logger(GuestClaimService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Claim every unowned row carrying `anonId` for `userId`.
   *
   * Never throws. A login that succeeded must not be turned into a 500 because
   * the follow-up bookkeeping failed — the user is authenticated either way, and
   * the worst outcome of a failure here is the pre-existing behaviour of orders
   * staying invisible until the next sign-in.
   */
  async claimForUser(userId: number, anonId: string | null | undefined) {
    if (!anonId) return { orders: 0, fileProcesses: 0 };

    try {
      // Sequential rather than a transaction. These are two independent
      // ownership stamps and neither read path joins them, so a partial claim
      // degrades to "some rows visible" rather than to an inconsistent state —
      // and the next sign-in finishes the job.
      const orders = await this.prisma.printOrder.updateMany({
        where: { userId: null, anonId },
        data: { userId, anonId: null },
      });

      const fileProcesses = await this.prisma.fileProcess.updateMany({
        where: { userId: null, anonId },
        data: { userId, anonId: null },
      });

      if (orders.count > 0 || fileProcesses.count > 0) {
        this.logger.log(
          `claimed ${orders.count} order(s) and ${fileProcesses.count} upload(s) ` +
            `for user ${userId}`,
        );
      }

      return { orders: orders.count, fileProcesses: fileProcesses.count };
    } catch (error: any) {
      this.logger.error(
        `guest claim failed for user ${userId}: ${error?.message}`,
      );
      return { orders: 0, fileProcesses: 0 };
    }
  }
}

import { Test, TestingModule } from '@nestjs/testing';
import { GuestClaimService } from './guest-claim.service';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Signing in used to hide your own work: ownership is stamped once at create
 * time, and every read filters on `userId` the moment one is present, so a
 * guest-placed order (`userId: null`) stopped matching the instant its owner
 * authenticated. On the dev database that was every order ever placed.
 */
describe('GuestClaimService', () => {
  let service: GuestClaimService;
  let prisma: {
    printOrder: { updateMany: jest.Mock };
    fileProcess: { updateMany: jest.Mock };
  };

  const ANON = 'UYdKDRzcdSRBvyBq95KBc6ENm-EeFPvBcHpgsK4n2hg';

  beforeEach(async () => {
    prisma = {
      printOrder: { updateMany: jest.fn().mockResolvedValue({ count: 2 }) },
      fileProcess: { updateMany: jest.fn().mockResolvedValue({ count: 3 }) },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        GuestClaimService,
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();

    service = module.get(GuestClaimService);
  });

  it('claims orders and uploads for the signing-in user', async () => {
    const result = await service.claimForUser(7, ANON);

    expect(prisma.printOrder.updateMany).toHaveBeenCalledWith({
      where: { userId: null, anonId: ANON },
      data: { userId: 7, anonId: null },
    });
    expect(prisma.fileProcess.updateMany).toHaveBeenCalledWith({
      where: { userId: null, anonId: ANON },
      data: { userId: 7, anonId: null },
    });
    expect(result).toEqual({ orders: 2, fileProcesses: 3 });
  });

  /**
   * The clause that stops a stale anonId reassigning rows another account
   * already owns. Without `userId: null` this is a takeover primitive.
   */
  it('never touches a row that already has an owner', async () => {
    await service.claimForUser(7, ANON);

    for (const call of [
      prisma.printOrder.updateMany.mock.calls[0][0],
      prisma.fileProcess.updateMany.mock.calls[0][0],
    ]) {
      expect(call.where.userId).toBeNull();
    }
  });

  it.each([[null], [undefined], ['']])(
    'is a no-op without a guest cookie (%p)',
    async (anonId) => {
      const result = await service.claimForUser(7, anonId as string | null);

      expect(prisma.printOrder.updateMany).not.toHaveBeenCalled();
      expect(prisma.fileProcess.updateMany).not.toHaveBeenCalled();
      expect(result).toEqual({ orders: 0, fileProcesses: 0 });
    },
  );

  /**
   * A login that already succeeded must not become a 500 because the follow-up
   * bookkeeping failed. The user is authenticated either way; the worst case is
   * the pre-existing behaviour of orders staying invisible until next sign-in.
   */
  it('swallows a database failure rather than failing the login', async () => {
    prisma.printOrder.updateMany.mockRejectedValue(new Error('connection lost'));

    await expect(service.claimForUser(7, ANON)).resolves.toEqual({
      orders: 0,
      fileProcesses: 0,
    });
  });
});

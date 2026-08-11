import { Test, TestingModule } from '@nestjs/testing';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { PricingController } from './pricing.controller';
import { PricingService } from './pricing.service';
import { autoMock } from '../../test/auto-mock';
import { RateEntryDto } from './dto/rate-entry.dto';
import { CreateRateCardDto } from './dto/create-rate-card.dto';

/**
 * Guards and permissions for this controller are asserted in
 * src/access-control.spec.ts, against the routes Nest actually registers. What
 * is left here is the DTO layer: the global `ValidationPipe` is the only thing
 * standing between a typo in an admin form and a price nobody intended, so the
 * bounds it enforces are worth pinning.
 */
describe('PricingController', () => {
  let controller: PricingController;
  let service: { getActiveCardPublic: jest.Mock; createDraft: jest.Mock };

  beforeEach(async () => {
    service = {
      getActiveCardPublic: jest.fn(),
      createDraft: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [PricingController],
      providers: [{ provide: PricingService, useValue: service }],
    })
      .useMocker(autoMock)
      .compile();

    controller = module.get(PricingController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('takes the draft author from the session, never the body', () => {
    // Same rule as every other controller here: an identity in a request body
    // decides nothing.
    controller.create({ platformFee: 1 } as any, {
      user: { id: 42 },
      body: { createdById: 999 },
    } as any);

    expect(service.createDraft).toHaveBeenCalledWith({ platformFee: 1 }, 42);
  });

  describe('RateEntryDto', () => {
    const entry = (overrides: Partial<RateEntryDto> = {}) =>
      plainToInstance(RateEntryDto, {
        printColor: 'B_W',
        sides: 'SINGLE_SIDED',
        tier: 0,
        rate: 2,
        ...overrides,
      });

    it('accepts a well-formed entry', async () => {
      expect(await validate(entry())).toHaveLength(0);
    });

    it('refuses a zero or negative rate', async () => {
      // A zero rate is a free print. `activate` refuses one too; this refuses
      // it a step earlier, with a message naming the field.
      expect(await validate(entry({ rate: 0 }))).not.toHaveLength(0);
      expect(await validate(entry({ rate: -1 }))).not.toHaveLength(0);
    });

    it('refuses a tier outside the three the card has', async () => {
      expect(await validate(entry({ tier: 3 }))).not.toHaveLength(0);
      expect(await validate(entry({ tier: -1 }))).not.toHaveLength(0);
    });

    it('refuses more precision than Taka has', async () => {
      expect(await validate(entry({ rate: 2.005 }))).not.toHaveLength(0);
    });

    it('refuses a colour or sides value the enum does not have', async () => {
      expect(
        await validate(entry({ printColor: 'SEPIA' as any })),
      ).not.toHaveLength(0);
      expect(
        await validate(entry({ sides: 'TRIPLE_SIDED' as any })),
      ).not.toHaveLength(0);
    });
  });

  describe('CreateRateCardDto', () => {
    const card = (overrides: Record<string, unknown> = {}) =>
      plainToInstance(CreateRateCardDto, {
        platformFee: 1,
        tier0MaxPct: 10,
        tier1MaxPct: 50,
        ...overrides,
      });

    it('accepts a settings-only draft (the grid can be cloned or filled later)', async () => {
      expect(await validate(card())).toHaveLength(0);
    });

    it('refuses coverage cutoffs outside 1..99', async () => {
      // 0 or 100 would make a tier unreachable — the same condition `activate`
      // checks, caught here for the obvious cases.
      expect(await validate(card({ tier0MaxPct: 0 }))).not.toHaveLength(0);
      expect(await validate(card({ tier1MaxPct: 100 }))).not.toHaveLength(0);
    });

    it('refuses a negative platform fee', async () => {
      expect(await validate(card({ platformFee: -1 }))).not.toHaveLength(0);
    });

    it('refuses more entries than the grid has', async () => {
      const rates = Array.from({ length: 13 }, () => ({
        printColor: 'B_W',
        sides: 'SINGLE_SIDED',
        tier: 0,
        rate: 2,
      }));
      expect(await validate(card({ rates }))).not.toHaveLength(0);
    });

    it('validates each nested rate entry', async () => {
      const withBadRate = card({
        rates: [
          { printColor: 'B_W', sides: 'SINGLE_SIDED', tier: 0, rate: 0 },
        ],
      });
      expect(await validate(withBadRate)).not.toHaveLength(0);
    });
  });
});

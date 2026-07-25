import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from './prisma.service';
import { autoMock } from '../test/auto-mock';

describe('PrismaService', () => {
  let service: PrismaService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [PrismaService],
    })
      .useMocker(autoMock)
      .compile();

    service = module.get<PrismaService>(PrismaService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});

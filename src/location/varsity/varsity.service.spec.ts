import { Test, TestingModule } from '@nestjs/testing';
import { VarsityService } from './varsity.service';
import { autoMock } from '../../test/auto-mock';

describe('VarsityService', () => {
  let service: VarsityService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [VarsityService],
    })
      .useMocker(autoMock)
      .compile();

    service = module.get<VarsityService>(VarsityService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});

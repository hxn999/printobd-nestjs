import { Test, TestingModule } from '@nestjs/testing';
import { VarsityService } from './varsity.service';

describe('VarsityService', () => {
  let service: VarsityService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [VarsityService],
    }).compile();

    service = module.get<VarsityService>(VarsityService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});

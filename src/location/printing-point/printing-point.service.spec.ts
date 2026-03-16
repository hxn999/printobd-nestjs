import { Test, TestingModule } from '@nestjs/testing';
import { PrintingPointService } from './printing-point.service';

describe('PrintingPointService', () => {
  let service: PrintingPointService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [PrintingPointService],
    }).compile();

    service = module.get<PrintingPointService>(PrintingPointService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});

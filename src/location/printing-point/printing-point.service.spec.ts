import { Test, TestingModule } from '@nestjs/testing';
import { PrintingPointService } from './printing-point.service';
import { autoMock } from '../../test/auto-mock';

describe('PrintingPointService', () => {
  let service: PrintingPointService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [PrintingPointService],
    })
      .useMocker(autoMock)
      .compile();

    service = module.get<PrintingPointService>(PrintingPointService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});

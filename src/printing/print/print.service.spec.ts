import { Test, TestingModule } from '@nestjs/testing';
import { PrintService } from './print.service';
import { autoMock } from '../../test/auto-mock';

describe('PrintService', () => {
  let service: PrintService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [PrintService],
    })
      .useMocker(autoMock)
      .compile();

    service = module.get<PrintService>(PrintService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});

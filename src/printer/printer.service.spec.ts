import { Test, TestingModule } from '@nestjs/testing';
import { PrinterService } from './printer.service';
import { autoMock } from '../test/auto-mock';

describe('PrinterService', () => {
  let service: PrinterService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [PrinterService],
    })
      .useMocker(autoMock)
      .compile();

    service = module.get<PrinterService>(PrinterService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});

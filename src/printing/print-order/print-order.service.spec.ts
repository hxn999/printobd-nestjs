import { Test, TestingModule } from '@nestjs/testing';
import { PrintOrderService } from './print-order.service';
import { autoMock } from '../../test/auto-mock';

describe('PrintOrderService', () => {
  let service: PrintOrderService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [PrintOrderService],
    })
      .useMocker(autoMock)
      .compile();

    service = module.get<PrintOrderService>(PrintOrderService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});

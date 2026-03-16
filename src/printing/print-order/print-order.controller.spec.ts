import { Test, TestingModule } from '@nestjs/testing';
import { PrintOrderController } from './print-order.controller';
import { PrintOrderService } from './print-order.service';

describe('PrintOrderController', () => {
  let controller: PrintOrderController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [PrintOrderController],
      providers: [PrintOrderService],
    }).compile();

    controller = module.get<PrintOrderController>(PrintOrderController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });
});

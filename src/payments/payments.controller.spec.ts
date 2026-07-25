import { Test, TestingModule } from '@nestjs/testing';
import { PaymentsController } from './payments.controller';
import { autoMock } from '../test/auto-mock';

describe('PaymentsController', () => {
  let controller: PaymentsController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [PaymentsController],
    })
      .useMocker(autoMock)
      .compile();

    controller = module.get<PaymentsController>(PaymentsController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });
});

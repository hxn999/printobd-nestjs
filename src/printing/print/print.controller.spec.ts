import { Test, TestingModule } from '@nestjs/testing';
import { PrintController } from './print.controller';
import { PrintService } from './print.service';
import { autoMock } from '../../test/auto-mock';

describe('PrintController', () => {
  let controller: PrintController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [PrintController],
      providers: [PrintService],
    })
      .useMocker(autoMock)
      .compile();

    controller = module.get<PrintController>(PrintController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });
});

import { Test, TestingModule } from '@nestjs/testing';
import { PrintingPointController } from './printing-point.controller';
import { PrintingPointService } from './printing-point.service';

describe('PrintingPointController', () => {
  let controller: PrintingPointController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [PrintingPointController],
      providers: [PrintingPointService],
    }).compile();

    controller = module.get<PrintingPointController>(PrintingPointController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });
});

import { Test, TestingModule } from '@nestjs/testing';
import { VarsityController } from './varsity.controller';
import { VarsityService } from './varsity.service';
import { autoMock } from '../../test/auto-mock';

describe('VarsityController', () => {
  let controller: VarsityController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [VarsityController],
      providers: [VarsityService],
    })
      .useMocker(autoMock)
      .compile();

    controller = module.get<VarsityController>(VarsityController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });
});

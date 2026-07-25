import { Test, TestingModule } from '@nestjs/testing';
import { FileProcessController } from './file-process.controller';
import { FileProcessService } from './file-process.service';
import { autoMock } from '../../test/auto-mock';

describe('FileProcessController', () => {
  let controller: FileProcessController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [FileProcessController],
      providers: [FileProcessService],
    })
      .useMocker(autoMock)
      .compile();

    controller = module.get<FileProcessController>(FileProcessController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });
});

import { Test, TestingModule } from '@nestjs/testing';
import { FileProcessService } from './file-process.service';
import { autoMock } from '../../test/auto-mock';

describe('FileProcessService', () => {
  let service: FileProcessService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [FileProcessService],
    })
      .useMocker(autoMock)
      .compile();

    service = module.get<FileProcessService>(FileProcessService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});

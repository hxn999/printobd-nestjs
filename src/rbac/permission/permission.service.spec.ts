import { Test, TestingModule } from '@nestjs/testing';
import { PermissionService } from './permission.service';
import { autoMock } from '../../test/auto-mock';

describe('PermissionService', () => {
  let service: PermissionService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [PermissionService],
    })
      .useMocker(autoMock)
      .compile();

    service = module.get<PermissionService>(PermissionService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});

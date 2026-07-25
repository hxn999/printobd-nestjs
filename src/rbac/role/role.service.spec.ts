import { Test, TestingModule } from '@nestjs/testing';
import { RoleService } from './role.service';
import { autoMock } from '../../test/auto-mock';

describe('RoleService', () => {
  let service: RoleService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [RoleService],
    })
      .useMocker(autoMock)
      .compile();

    service = module.get<RoleService>(RoleService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});

import { Test, TestingModule } from '@nestjs/testing';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { autoMock } from '../test/auto-mock';

describe('AuthController', () => {
  let controller: AuthController;
  let authService: { resetPassword: jest.Mock };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [AuthController],
    })
      .useMocker(autoMock)
      .compile();

    controller = module.get<AuthController>(AuthController);
    authService = module.get(AuthService);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  // hardening-plan #23: the token used to travel as `?token=`, which lands
  // in access logs, proxies and Referer headers. It's body-only now.
  it('reset-password reads the token from the body, not a query param', async () => {
    authService.resetPassword.mockResolvedValue({ message: 'ok' });

    await controller.resetPassword({
      token: 'raw-token',
      password: 'new-password',
    } as any);

    expect(authService.resetPassword).toHaveBeenCalledWith(
      'raw-token',
      'new-password',
    );
  });
});

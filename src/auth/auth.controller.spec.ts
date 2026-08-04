import { BadRequestException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { autoMock } from '../test/auto-mock';

describe('AuthController', () => {
  let controller: AuthController;
  let authService: Record<string, jest.Mock>;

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

  it('login delegates to authService.login with the response and credentials', async () => {
    const res = {} as any;
    authService.login.mockResolvedValue('login-result');
    const credentials = { email: 'a@b.com', password: 'pw' } as any;

    const result = await controller.login(res, credentials);

    expect(authService.login).toHaveBeenCalledWith('a@b.com', 'pw', res);
    expect(result).toBe('login-result');
  });

  it('getCurrentUser throws when the request has no user', async () => {
    await expect(
      controller.getCurrentUser({ user: undefined } as any),
    ).rejects.toThrow(BadRequestException);
    expect(authService.getCurrentUser).not.toHaveBeenCalled();
  });

  it('getCurrentUser throws when the user has no id', async () => {
    await expect(
      controller.getCurrentUser({ user: {} } as any),
    ).rejects.toThrow(BadRequestException);
    expect(authService.getCurrentUser).not.toHaveBeenCalled();
  });

  it('getCurrentUser delegates to authService with the authenticated user id', async () => {
    authService.getCurrentUser.mockResolvedValue({ id: 1 });

    const result = await controller.getCurrentUser({
      user: { id: 1 },
    } as any);

    expect(authService.getCurrentUser).toHaveBeenCalledWith(1);
    expect(result).toEqual({ id: 1 });
  });

  it('changePassword throws when the request has no user', async () => {
    await expect(
      controller.changePassword({ user: undefined } as any, {} as any),
    ).rejects.toThrow(BadRequestException);
    expect(authService.changePassword).not.toHaveBeenCalled();
  });

  it('changePassword delegates to authService with the authenticated user id', async () => {
    authService.changePassword.mockResolvedValue({ message: 'ok' });
    const dto = { prevPassword: 'old', newPassword: 'new' } as any;

    const result = await controller.changePassword(
      { user: { id: 5 } } as any,
      dto,
    );

    expect(authService.changePassword).toHaveBeenCalledWith(5, dto);
    expect(result).toEqual({ message: 'ok' });
  });

  it('forgotPassword delegates to authService with the email', async () => {
    authService.forgotPassword.mockResolvedValue({ message: 'ok' });

    const result = await controller.forgotPassword({
      email: 'a@b.com',
    } as any);

    expect(authService.forgotPassword).toHaveBeenCalledWith('a@b.com');
    expect(result).toEqual({ message: 'ok' });
  });

  it('googleLogin delegates to authService.googleLogin with the response and idToken', async () => {
    const res = {} as any;
    authService.googleLogin.mockResolvedValue('google-result');

    const result = await controller.googleLogin(res, {
      idToken: 'id-token',
    } as any);

    expect(authService.googleLogin).toHaveBeenCalledWith('id-token', res);
    expect(result).toBe('google-result');
  });
});

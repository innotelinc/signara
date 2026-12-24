import { Response } from 'express';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';

describe('AuthController login redirect', () => {
  function setup(overrides: Record<string, unknown> = {}) {
    const auth = {
      ssoConfigured: jest.fn().mockReturnValue(true),
      webUrl: jest.fn().mockReturnValue('https://app.example.test'),
      loginErrorUrl: jest
        .fn()
        .mockImplementation((code: string) => `https://app.example.test/login?error=${code}`),
      createLoginState: jest.fn().mockReturnValue('signed-state'),
      buildLoginUrl: jest
        .fn()
        .mockReturnValue(
          'https://auth.example.test/application/o/authorize/?client_id=signara-web',
        ),
      cookieDomain: jest.fn().mockReturnValue(''),
      parseLoginState: jest.fn().mockReturnValue('/dashboard'),
      exchangeCode: jest.fn().mockResolvedValue({ access_token: 'idp-access' }),
      fetchUserinfo: jest.fn().mockResolvedValue({
        sub: 'idp-sub',
        email: 'ada@example.test',
        name: 'Ada Lovelace',
        groups: ['Signara'],
      }),
      loginWithIdp: jest
        .fn()
        .mockResolvedValue({ accessToken: 'app-access', refreshToken: 'app-refresh' }),
      ...overrides,
    };
    const controller = new AuthController(auth as unknown as AuthService);
    const res = {
      cookie: jest.fn(),
      clearCookie: jest.fn(),
      redirect: jest.fn((url: string) => ({ redirectedTo: url })),
    };
    return { auth, controller, res, resArg: res as unknown as Response };
  }

  it('returns to the web login page with an error when OIDC is not configured', () => {
    const { auth, controller, resArg } = setup({
      ssoConfigured: jest.fn().mockReturnValue(false),
    });

    const result = controller.login('/dashboard', resArg);

    expect(result).toEqual({
      url: 'https://app.example.test/login?error=sso_not_configured',
      statusCode: 302,
    });
    expect(auth.loginErrorUrl).toHaveBeenCalledWith('sso_not_configured');
    expect(auth.createLoginState).not.toHaveBeenCalled();
    expect(auth.buildLoginUrl).not.toHaveBeenCalled();
    expect((resArg as unknown as { cookie: jest.Mock }).cookie).not.toHaveBeenCalled();
  });

  it('redirects to Authentik and binds the signed state cookie when configured', () => {
    const { auth, controller, resArg } = setup();

    const result = controller.login('/dashboard', resArg);

    expect(result).toEqual({
      url: 'https://auth.example.test/application/o/authorize/?client_id=signara-web',
      statusCode: 302,
    });
    expect(auth.createLoginState).toHaveBeenCalledWith('/dashboard');
    expect(auth.buildLoginUrl).toHaveBeenCalledWith('signed-state');
    expect((resArg as unknown as { cookie: jest.Mock }).cookie).toHaveBeenCalledWith(
      'signara_oidc_state',
      'signed-state',
      expect.objectContaining({ httpOnly: true, sameSite: 'lax', path: '/api/v1/auth' }),
    );
  });

  it('sends callback failures to the web login error page instead of throwing JSON', async () => {
    const cases = [
      { name: 'identity provider error', args: [undefined, undefined, 'access_denied', {}] },
      { name: 'missing code', args: [undefined, 'state', undefined, {}] },
      {
        name: 'state cookie mismatch',
        args: ['code', 'state', undefined, { cookies: { signara_oidc_state: 'other' } }],
      },
    ] as const;

    for (const testCase of cases) {
      const { auth, controller, res, resArg } = setup();
      await controller.callback(
        testCase.args[0] as string | undefined,
        testCase.args[1] as string | undefined,
        testCase.args[2] as string | undefined,
        testCase.args[3] as never,
        resArg,
      );
      expect(auth.loginErrorUrl).toHaveBeenCalledWith('sso_failed');
      expect(res.redirect).toHaveBeenCalledWith('https://app.example.test/login?error=sso_failed');
      expect(res.clearCookie).toHaveBeenCalledWith('signara_oidc_state', { path: '/api/v1/auth' });
      expect(auth.exchangeCode).not.toHaveBeenCalled();
    }
  });

  it('redirects to the web error page when token exchange or login fails', async () => {
    const { auth, controller, res, resArg } = setup({
      exchangeCode: jest.fn().mockRejectedValue(new Error('token endpoint unreachable')),
    });
    const req = { cookies: { signara_oidc_state: 'good-state' }, headers: {}, ip: '127.0.0.1' };

    await controller.callback('code', 'good-state', undefined, req as never, resArg);

    expect(auth.loginWithIdp).not.toHaveBeenCalled();
    expect(res.redirect).toHaveBeenCalledWith('https://app.example.test/login?error=sso_failed');
    expect(res.cookie).not.toHaveBeenCalled();
  });

  it('establishes cookies and lands on the requested page after a good callback', async () => {
    const { auth, controller, res, resArg } = setup();
    const req = { cookies: { signara_oidc_state: 'good-state' }, headers: {}, ip: '127.0.0.1' };

    await controller.callback('code', 'good-state', undefined, req as never, resArg);

    expect(auth.parseLoginState).toHaveBeenCalledWith('good-state');
    expect(auth.exchangeCode).toHaveBeenCalledWith('code');
    expect(auth.loginWithIdp).toHaveBeenCalledWith(
      { sub: 'idp-sub', email: 'ada@example.test', name: 'Ada Lovelace', groups: ['Signara'] },
      'unknown',
      '127.0.0.1',
    );
    expect(res.cookie).toHaveBeenCalledWith(
      'signara_access',
      'app-access',
      expect.objectContaining({ httpOnly: true, path: '/' }),
    );
    expect(res.cookie).toHaveBeenCalledWith(
      'signara_refresh',
      'app-refresh',
      expect.objectContaining({ httpOnly: true, sameSite: 'strict', path: '/api/v1/auth' }),
    );
    expect(res.redirect).toHaveBeenCalledWith('https://app.example.test/dashboard');
  });
});

import { Test } from '@nestjs/testing';
import jwt from 'jsonwebtoken';
import { AuthService } from './auth.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ConfigService } from '@nestjs/config';

const ACCESS_SECRET = 'access-secret-for-tests';
const REFRESH_SECRET = 'refresh-secret-for-tests';

function configValue(key: string): string | string[] | undefined {
  const values: Record<string, string | string[]> = {
    'auth.jwtAccessSecret': ACCESS_SECRET,
    'auth.jwtRefreshSecret': REFRESH_SECRET,
    'app.webUrl': 'https://app.example.test',
    'oidc.clientId': 'signara-test',
    'oidc.clientSecret': 'client-secret-for-tests',
    'oidc.redirectUri': 'https://api.example.test/api/v1/auth/callback',
    'oidc.authorizationUrl': 'https://auth.example.test/application/o/authorize/',
    'oidc.tokenUrl': 'https://auth.example.test/application/o/token/',
    'oidc.userinfoUrl': 'https://auth.example.test/application/o/userinfo/',
    'oidc.scopes': ['openid', 'profile', 'email'],
  };
  return values[key];
}

describe('AuthService security invariants', () => {
  let service: AuthService;
  const prismaMock = {
    session: {
      findFirst: jest.fn(),
      updateMany: jest.fn(),
      create: jest.fn(),
    },
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    const moduleRef = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: ConfigService, useValue: { get: configValue } },
      ],
    }).compile();
    service = moduleRef.get(AuthService);
  });

  it('signs and verifies OIDC state while rejecting external redirects', () => {
    const state = service.createLoginState('https://attacker.example/steal');

    expect(service.parseLoginState(state)).toBe('/');
    expect(service.parseLoginState(service.createLoginState('/dashboard'))).toBe('/dashboard');
    expect(() => service.parseLoginState(`${state}.tampered`)).toThrow(
      'Invalid or expired login state',
    );
  });

  it('reports Cerulean SSO as unconfigured when OIDC settings are missing', () => {
    const unconfigured = new AuthService(
      {
        get: (key: string) => (key.startsWith('oidc.') ? undefined : configValue(key)),
      } as unknown as ConfigService,
      prismaMock as unknown as PrismaService,
    );

    const noSecret = new AuthService(
      {
        get: (key: string) => (key === 'oidc.clientSecret' ? '' : configValue(key)),
      } as unknown as ConfigService,
      prismaMock as unknown as PrismaService,
    );

    expect(unconfigured.ssoConfigured()).toBe(false);
    expect(() => unconfigured.buildLoginUrl('state')).toThrow(
      'Cerulean single sign-on is not configured',
    );
    expect(noSecret.ssoConfigured()).toBe(false);
    expect(service.loginErrorUrl('sso_failed')).toBe(
      'https://app.example.test/login?error=sso_failed',
    );
    expect(service.ssoConfigured()).toBe(true);
    expect(service.buildLoginUrl('state')).toBe(
      'https://auth.example.test/application/o/authorize/?client_id=signara-test&response_type=code&scope=openid+profile+email&redirect_uri=https%3A%2F%2Fapi.example.test%2Fapi%2Fv1%2Fauth%2Fcallback&state=state',
    );
  });

  it('rejects refresh tokens signed for another token purpose before database lookup', async () => {
    const accessToken = jwt.sign(
      { sub: 'user-1', email: 'user@example.test', type: 'access' },
      ACCESS_SECRET,
      { algorithm: 'HS256', expiresIn: '15m' },
    );

    await expect(service.refresh(accessToken, 'browser', '127.0.0.1')).rejects.toThrow(
      'Invalid or expired refresh token',
    );
    expect(prismaMock.session.findFirst).not.toHaveBeenCalled();
  });
});

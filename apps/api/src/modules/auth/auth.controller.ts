import {
  Body,
  Controller,
  Get,
  Logger,
  Post,
  Query,
  Redirect,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { AuthService, LoginErrorCode } from './auth.service';
import { CurrentUser, Public } from '../../common/decorators';
import { AuthenticatedUser } from '../../common/types';

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(private readonly auth: AuthService) {}

  /** Step 1 of the OIDC flow — redirect to Authentik. */
  @Public()
  @Get('login')
  @Redirect()
  @ApiOperation({ summary: 'Redirect to the identity provider (Authentik) login' })
  login(@Query('next') next: string | undefined, @Res({ passthrough: true }) res: Response) {
    if (!this.auth.ssoConfigured()) {
      // No identity provider is configured, so there is nowhere to send the
      // browser. Return to the web login page with an explanation instead of
      // redirecting to an empty URL (which repeated the login route forever).
      return { url: this.auth.loginErrorUrl('sso_not_configured'), statusCode: 302 };
    }
    const state = this.auth.createLoginState(next);
    // Bind the signed state to the browser that initiated the flow.
    res.cookie('signara_oidc_state', state, {
      ...this.cookieOptions(10 * 60),
      sameSite: 'lax',
      path: '/api/v1/auth',
    });
    return { url: this.auth.buildLoginUrl(state), statusCode: 302 };
  }

  /** Step 2 — Authentik redirects back with an authorization code. */
  @Public()
  @Get('callback')
  @ApiOperation({ summary: 'OIDC callback — exchange code and establish the session' })
  async callback(
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Query('error') error: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (error) return this.failLogin(res, 'sso_failed');
    if (!code || !state) return this.failLogin(res, 'sso_failed');

    const stateCookie = req.cookies?.signara_oidc_state;
    if (!stateCookie || stateCookie.length > 4096 || stateCookie !== state) {
      return this.failLogin(res, 'sso_failed');
    }
    res.clearCookie('signara_oidc_state', { path: '/api/v1/auth' });

    try {
      const nextPath = this.auth.parseLoginState(state);
      const tokens = await this.auth.exchangeCode(code);
      const userinfo = await this.auth.fetchUserinfo(tokens.access_token);
      if (
        typeof userinfo.sub !== 'string' ||
        !userinfo.sub ||
        typeof userinfo.email !== 'string' ||
        !userinfo.email
      ) {
        throw new UnauthorizedException('Identity provider response missing required claims');
      }
      const pair = await this.auth.loginWithIdp(
        {
          sub: String(userinfo.sub),
          email: String(userinfo.email),
          name: typeof userinfo.name === 'string' ? userinfo.name : undefined,
          groups: Array.isArray(userinfo.groups) ? userinfo.groups.map(String) : undefined,
        },
        this.fingerprint(req),
        String(req.ip ?? 'unknown'),
      );

      this.setAuthCookies(res, pair.accessToken, pair.refreshToken);
      // Land the browser in the web app (app.<domain>), not on a raw API 404.
      const webUrl = this.auth.webUrl();
      return res.redirect(new URL(nextPath, webUrl).toString());
    } catch (cause) {
      // Canceled consent, a stale state, a rotated client secret or an
      // unreachable provider all end on the branded login page with a retry,
      // never on a raw JSON error from the API origin.
      this.logger.warn(
        `Cerulean sign-in failed at callback: ${cause instanceof Error ? cause.name : 'unknown error'}`,
      );
      return this.failLogin(res, 'sso_failed');
    }
  }

  /** Refreshes the access token using the refresh cookie. */
  @Public()
  @Post('refresh')
  @ApiOperation({ summary: 'Rotate the session and issue a fresh access token' })
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const refreshToken = req.cookies?.signara_refresh;
    if (!refreshToken) throw new UnauthorizedException('Missing refresh token');
    const pair = await this.auth.refresh(
      refreshToken,
      this.fingerprint(req),
      String(req.ip ?? 'unknown'),
    );
    this.setAuthCookies(res, pair.accessToken, pair.refreshToken);
    return { accessToken: pair.accessToken, expiresIn: pair.expiresIn };
  }

  /** Logs out — revokes the session and clears cookies. */
  @Post('logout')
  @ApiOperation({ summary: 'Revoke the current session' })
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const refreshToken = req.cookies?.signara_refresh;
    if (refreshToken) {
      await this.auth.revokeSession(refreshToken, this.fingerprint(req));
    }
    res.clearCookie('signara_access', this.cookieOptions(15 * 60));
    res.clearCookie('signara_refresh', {
      ...this.cookieOptions(30 * 24 * 60 * 60),
      path: '/api/v1/auth',
    });
    return { success: true };
  }

  /** Current user profile (JWT-authenticated). */
  @Get('me')
  @ApiOperation({ summary: 'Get the current user and active tenant' })
  me(@CurrentUser() user: AuthenticatedUser) {
    return user;
  }

  private setAuthCookies(res: Response, accessToken: string, refreshToken: string): void {
    res.cookie('signara_access', accessToken, this.cookieOptions(15 * 60));
    res.cookie('signara_refresh', refreshToken, {
      ...this.cookieOptions(30 * 24 * 60 * 60),
      sameSite: 'strict',
      path: '/api/v1/auth',
    });
  }

  /** Clears any half-finished login state and sends the browser to the web error page. */
  private failLogin(res: Response, code: LoginErrorCode): void {
    res.clearCookie('signara_oidc_state', { path: '/api/v1/auth' });
    res.redirect(this.auth.loginErrorUrl(code));
  }

  private cookieOptions(maxAgeSeconds: number) {
    const domain = this.auth.cookieDomain();
    return {
      httpOnly: true,
      secure: process.env.SESSION_COOKIE_SECURE === 'true',
      sameSite: 'lax' as const,
      maxAge: maxAgeSeconds * 1000,
      path: '/',
      ...(domain ? { domain } : {}),
    };
  }

  private fingerprint(req: Request): string {
    return String(req.headers['user-agent'] ?? 'unknown').slice(0, 256);
  }
}

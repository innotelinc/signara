import { renderToString } from 'react-dom/server';
import { LoginInterstitial } from './login-interstitial';
import LoginPage from './page';

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

function text(html: string): string {
  return html.replace(/<!-- -->/g, '');
}

describe('Cerulean login interstitial', () => {
  it('explains that SSO is not configured instead of redirecting when the API reports it', () => {
    const html = text(renderToString(<LoginInterstitial error="sso_not_configured" />));

    expect(html).toContain('Cerulean sign-in is not available');
    expect(html).toContain('not connected on this server yet');
    expect(html).toContain('Open the link from your email to sign the document');
    expect(html).toContain('Try again');
    expect(html).toContain('Back to home');
    expect(html).toContain('href="http://localhost:8000/api/v1/auth/login?next=/dashboard"');
    expect(html).not.toContain('Redirecting you to Authentik');
    // Sign-in stays OIDC-only: no credential form of any kind is rendered.
    expect(html).not.toContain('<form');
    expect(html).not.toContain('type="password"');
  });

  it('shows a generic failure message for other login errors', () => {
    const html = text(renderToString(<LoginInterstitial error="sso_failed" />));

    expect(html).toContain('Cerulean sign-in is not available');
    expect(html).toContain('could not complete the sign-in');
    expect(html).not.toContain('not connected on this server yet');
  });

  it('starts the countdown to the API login when there is no error', () => {
    const html = text(renderToString(<LoginInterstitial />));

    expect(html).toContain('Sign in to Signara');
    expect(html).toContain('Redirecting you to Authentik');
    expect(html).toContain('Continue now');
    expect(html).toContain('api/v1/auth/login?next=/dashboard');
    expect(html).not.toContain('Cerulean sign-in is not available');
  });

  it('passes the error query value from the page to the interstitial', () => {
    const html = text(renderToString(<LoginPage searchParams={{ error: 'sso_not_configured' }} />));

    expect(html).toContain('Cerulean sign-in is not available');
    expect(html).toContain('not connected on this server yet');
  });
});

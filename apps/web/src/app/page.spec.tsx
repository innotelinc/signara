import { renderToString } from 'react-dom/server';
import LandingPage from './page';

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

describe('Landing page sign-in links', () => {
  it('sends every sign-in link to the login page, not straight to the API route', () => {
    const html = renderToString(<LandingPage />);
    const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1]);

    // Header "Sign in", hero "Get started" and the closing "Sign in with Cerulean".
    expect(hrefs.filter((href) => href === '/login')).toHaveLength(3);
    expect(hrefs.some((href) => href.includes('/api/v1/auth/login'))).toBe(false);
  });
});

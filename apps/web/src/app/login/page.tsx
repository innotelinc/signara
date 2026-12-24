import type { Metadata } from 'next';
import { LoginInterstitial } from './login-interstitial';

export const metadata: Metadata = { title: 'Sign in' };

export default function LoginPage({
  searchParams,
}: {
  searchParams?: { error?: string | string[] };
}) {
  // The identity provider flow is delegated to the API: the interstitial
  // auto-redirects to GET /api/v1/auth/login, which bounces to Authentik, and
  // the callback establishes the session cookies. When the API has no identity
  // provider configured it sends the browser back here with an error code.
  const raw = searchParams?.error;
  const error = Array.isArray(raw) ? raw[0] : raw;
  return <LoginInterstitial error={error} />;
}

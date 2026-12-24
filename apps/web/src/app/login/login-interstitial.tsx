'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { PenLine, ShieldCheck, ArrowRight, TriangleAlert } from 'lucide-react';
import { env } from '@/lib/env';

interface LoginErrorInfo {
  title: string;
  body: string;
  signingHint?: boolean;
}

const LOGIN_ERRORS: Record<string, LoginErrorInfo> = {
  sso_not_configured: {
    title: 'Cerulean sign-in is not available',
    body: 'Cerulean single sign-on is not connected on this server yet. An administrator must add the identity provider (OpenID Connect) settings for this deployment.',
    signingHint: true,
  },
  sso_failed: {
    title: 'Cerulean sign-in is not available',
    body: 'Cerulean could not complete the sign-in. Try again, or contact your administrator if the problem continues.',
  },
};

const FALLBACK_ERROR: LoginErrorInfo = LOGIN_ERRORS.sso_failed;

/** Branded interstitial shown while the browser hops to Authentik. */
export function LoginInterstitial({ error }: { error?: string }) {
  const [countdown, setCountdown] = useState(3);
  const [checkingSession, setCheckingSession] = useState(true);
  const loginHref = `${env.apiUrl}/api/v1/auth/login?next=/dashboard`;
  const errorInfo = error
    ? Object.prototype.hasOwnProperty.call(LOGIN_ERRORS, error)
      ? LOGIN_ERRORS[error]
      : FALLBACK_ERROR
    : null;

  // Someone who already has a session should go straight to the app, even if
  // single sign-on is not configured for new sign-ins.
  useEffect(() => {
    let active = true;
    fetch(`${env.apiUrl}/api/v1/auth/refresh`, { method: 'POST', credentials: 'include' })
      .then((response) => {
        if (!active) return;
        if (response.ok) {
          window.location.assign('/dashboard');
          return;
        }
        setCheckingSession(false);
      })
      .catch(() => {
        if (active) setCheckingSession(false);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (errorInfo || checkingSession) return;
    if (countdown <= 0) {
      window.location.assign(loginHref);
      return;
    }
    const timer = setTimeout(() => setCountdown((n) => n - 1), 1000);
    return () => clearTimeout(timer);
  }, [countdown, loginHref, errorInfo, checkingSession]);

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-ink-950 px-6 text-center">
      <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-primary-500 shadow-lg">
        {errorInfo ? (
          <TriangleAlert className="h-7 w-7 text-white" />
        ) : (
          <PenLine className="h-7 w-7 text-white" />
        )}
      </span>
      <h1 className="mt-6 text-2xl font-bold tracking-tight text-white">
        {errorInfo ? errorInfo.title : 'Sign in to Signara'}
      </h1>

      {errorInfo ? (
        <>
          <div role="alert" className="mt-3 max-w-md space-y-2">
            <p className="text-sm leading-relaxed text-slate-400">{errorInfo.body}</p>
            {errorInfo.signingHint ? (
              <p className="text-sm leading-relaxed text-slate-400">
                Have a signing link? Open the link from your email to sign the document.
              </p>
            ) : null}
          </div>
          <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
            <a
              href={loginHref}
              className="btn bg-primary-500 px-6 py-3 text-white hover:bg-primary-600"
            >
              Try again
              <ArrowRight className="h-4 w-4" />
            </a>
            <Link
              href="/"
              className="btn border border-white/20 bg-white/5 px-6 py-3 text-white hover:bg-white/10"
            >
              Back to home
            </Link>
          </div>
        </>
      ) : (
        <>
          <p className="mt-2 max-w-sm text-sm text-slate-400">
            Authentication is handled by the Cerulean auth &amp; trust stack. Redirecting you to
            Authentik{countdown > 0 ? ` in ${countdown}…` : '…'}
          </p>

          <div className="mt-6 h-1 w-40 overflow-hidden rounded-full bg-slate-800">
            <div
              className="h-full rounded-full bg-primary-500 transition-all duration-1000 ease-linear"
              style={{ width: `${((3 - countdown) / 3) * 100}%` }}
            />
          </div>

          <a
            href={loginHref}
            className="btn mt-8 bg-primary-500 px-6 py-3 text-white hover:bg-primary-600"
          >
            Continue now
            <ArrowRight className="h-4 w-4" />
          </a>
        </>
      )}

      <div className="mt-10 flex items-center gap-2 text-xs text-slate-500">
        <ShieldCheck className="h-3.5 w-3.5" />
        Cerulean SSO · signara.innotel.us
      </div>
    </div>
  );
}

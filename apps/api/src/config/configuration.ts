import { readFileSync } from 'node:fs';
/**
 * Credential from a mounted file when the deployment names one, else the plain
 * variable. Docker secrets land as files (`SMTP_PASS_FILE=/run/secrets/...`), so
 * the value never shows up in `docker inspect`; a deployment that only sets the
 * variable behaves exactly as before.
 */
function readSecret(name: string): string {
  const file = process.env[`${name}_FILE`];
  if (file) {
    try {
      return readFileSync(file, 'utf8').trim();
    } catch {
      return process.env[name] ?? '';
    }
  }
  return process.env[name] ?? '';
}

export default () => ({
  env: process.env.NODE_ENV ?? 'development',
  app: {
    name: process.env.APP_NAME ?? 'Signara',
    url: process.env.APP_URL ?? 'https://app.signara.innotel.us',
    apiUrl: process.env.API_URL ?? 'https://api.signara.innotel.us',
    webUrl: process.env.WEB_URL ?? 'https://app.signara.innotel.us',
    authUrl: process.env.AUTH_URL ?? 'https://auth.signara.innotel.us',
    port: Number(process.env.API_PORT ?? 8000),
    // Origins the browser is allowed to call the API from. Derived from the
    // web/app URLs (including the apex/parent domain the app is often also
    // served from) plus localhost for local development. CORS_ORIGINS, when
    // set, adds extra comma-separated origins on top of the derived list.
    corsOrigins: buildCorsOrigins(
      process.env.CORS_ORIGINS,
      process.env.WEB_URL ?? 'https://app.signara.innotel.us',
      process.env.APP_URL ?? 'https://app.signara.innotel.us',
    ),
  },
  database: {
    url:
      process.env.DATABASE_URL ??
      'postgresql://signara:signara@localhost:5432/signara?schema=public',
  },
  redis: {
    url: process.env.REDIS_URL ?? 'redis://localhost:6379',
  },
  s3: {
    endpoint: process.env.S3_ENDPOINT ?? 'http://localhost:9000',
    region: process.env.S3_REGION ?? 'us-east-1',
    bucket: process.env.S3_BUCKET ?? 'signara-documents',
    accessKey: process.env.S3_ACCESS_KEY ?? '',
    secretKey: process.env.S3_SECRET_KEY ?? '',
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE !== 'false',
    // Public-facing S3 origin (e.g. https://storage.signara.innotel.us) used
    // to generate presigned URLs browsers can actually reach. Falls back to
    // `endpoint` when unset.
    publicEndpoint: process.env.S3_PUBLIC_ENDPOINT ?? '',
  },
  meilisearch: {
    host: process.env.MEILISEARCH_HOST ?? 'http://localhost:7700',
    apiKey: process.env.MEILISEARCH_API_KEY ?? '',
  },
  oidc: {
    issuerUrl: process.env.OIDC_ISSUER_URL ?? '',
    clientId: process.env.OIDC_CLIENT_ID ?? '',
    clientSecret: process.env.OIDC_CLIENT_SECRET ?? '',
    jwksUrl: process.env.OIDC_JWKS_URL ?? '',
    redirectUri: process.env.OIDC_REDIRECT_URI ?? '',
    authorizationUrl: process.env.OIDC_AUTHORIZATION_URL ?? '',
    tokenUrl: process.env.OIDC_TOKEN_URL ?? '',
    userinfoUrl: process.env.OIDC_USERINFO_URL ?? '',
    scopes: (process.env.OIDC_SCOPES ?? 'openid profile email groups').split(' '),
    idpAdminGroup: process.env.IDP_ADMIN_GROUP ?? 'signara-admins',
  },
  auth: {
    jwtAccessSecret: process.env.JWT_ACCESS_SECRET ?? '',
    jwtAccessTtl: process.env.JWT_ACCESS_TTL ?? '15m',
    jwtRefreshSecret: process.env.JWT_REFRESH_SECRET ?? '',
    jwtRefreshTtl: process.env.JWT_REFRESH_TTL ?? '30d',
    cryptoMasterKey: process.env.CRYPTO_MASTER_KEY ?? '',
    cookieSecure: process.env.SESSION_COOKIE_SECURE === 'true',
    // Shared cookie domain so the httpOnly session cookies set by the API
    // (api.<domain>) are also visible to the web app (app.<domain>). Auto-
    // derived from API_URL when not set explicitly; empty for bare hosts/IPs.
    cookieDomain:
      process.env.COOKIE_DOMAIN ??
      deriveCookieDomain(process.env.API_URL ?? 'https://api.signara.innotel.us'),
  },
  certificates: {
    acmeDirectoryUrl: process.env.ACME_DIRECTORY_URL ?? '',
    acmeContactEmail: process.env.ACME_CONTACT_EMAIL ?? '',
    acmeDnsProvider: process.env.ACME_DNS_PROVIDER ?? '',
    acmeHttpChallenge: process.env.ACME_HTTP_CHALLENGE === 'true',
    ceruleanApiUrl: process.env.CERULEAN_API_URL ?? 'https://api.cerulean.com/v1',
    ceruleanApiKey: process.env.CERULEAN_API_KEY ?? '',
    internalPkiScript: process.env.INTERNAL_PKI_PROVISION_SCRIPT ?? '',
    cloudflareApiToken: process.env.CF_API_TOKEN ?? '',
  },
  rateLimit: {
    windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS ?? 60_000),
    max: Number(process.env.RATE_LIMIT_MAX ?? 100),
  },
  billing: {
    enabled: process.env.BILLING_ENABLED === 'true',
    stripeSecretKey: process.env.STRIPE_SECRET_KEY ?? '',
    stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET ?? '',
  },
  smtp: {
    host: process.env.SMTP_HOST ?? '',
    port: Number(process.env.SMTP_PORT ?? 587),
    secure: process.env.SMTP_SECURE, // 'true' = implicit TLS (SMTPS); unset → port 465 implies TLS
    user: process.env.SMTP_USER ?? '',
    pass: readSecret('SMTP_PASS'),
    // The product's own sender identity. SMTP_FROM cannot serve both jobs: it is
    // the mailbox Alertmanager sends as (the alerts address), and an invitation
    // arriving from "Signara Alerts <alertmanager@…>" is the wrong artifact
    // under the right transport. SMTP_PRODUCT_FROM is therefore its own key; the
    // fallback to SMTP_FROM keeps a deployment that has only ever set one
    // variable sending from its configured address rather than from a default
    // nobody authorised.
    from:
      process.env.SMTP_PRODUCT_FROM ??
      process.env.SMTP_FROM ??
      'Signara <no-reply@signara.innotel.us>',
    // The envelope sender (SMTP MAIL FROM), which is not the same thing as the
    // From header. A relay that authenticates a user generally refuses an
    // envelope it did not authenticate — Stalwart answers `501 5.5.4 You are not
    // allowed to send from this address` — and nodemailer derives the envelope
    // from `from` unless told otherwise. So when the product From is its own
    // address, this must stay the authenticated mailbox or every signing mail is
    // refused. Defaults to SMTP_USER, which is the only sender such a relay
    // accepts; set it explicitly when the relay authorises a different one.
    envelopeFrom: process.env.SMTP_ENVELOPE_FROM ?? process.env.SMTP_USER ?? '',
    // The name the relay's certificate is verified against (and the SNI offered).
    // A relay dialed by its LAN address whose certificate names a host fails
    // verification outright: "Hostname/IP does not match certificate's
    // altnames". Naming the certificate here fixes that with verification ON —
    // `tls.rejectUnauthorized` stays at its default — so this is the setting to
    // prefer over tlsInsecure below.
    tlsServername: process.env.SMTP_TLS_SERVERNAME ?? '',
    // Skipping verification altogether. Off unless the deployment asks for it
    // explicitly: it is a statement about one relay's certificate, not a
    // sensible default for any SMTP host, and it is the weaker answer to the
    // same problem tlsServername solves above.
    tlsInsecure: process.env.SMTP_TLS_INSECURE === 'true',
  },
  monitoring: {
    otelEndpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? '',
    sentryDsn: process.env.SENTRY_DSN ?? '',
  },
  // Automatic reminders for signing requests nobody has acted on (issue #82).
  // The sweep is a repeatable job on the signing queue, not a cron entry: if the
  // API is not running, nothing is reminded.
  reminders: {
    sweepIntervalMinutes: Number(process.env.REMINDER_SWEEP_INTERVAL_MINUTES ?? 360),
    // Wait this long after the last reminder before sending the next one.
    afterDays: Number(process.env.REMINDER_AFTER_DAYS ?? 3),
    // Stop after this many automatic reminders, so an ignored request cannot
    // become harassment.
    max: Number(process.env.REMINDER_MAX ?? 3),
  },
  // PAdES document sealing: each organization gets a self-signed seal
  // certificate the first time one of its requests completes; the private key
  // is encrypted with CRYPTO_MASTER_KEY. SEAL_TIMESTAMP_URL optionally adds
  // an RFC 3161 timestamp (PAdES B-T) when the service answers.
  seal: {
    timestampUrl: process.env.SEAL_TIMESTAMP_URL ?? '',
  },
  // Outbound signing webhooks (issue #85). `allowPrivate` is off by default:
  // endpoint URLs are tenant-supplied and the API is inside the deployment
  // network, so a webhook is otherwise a clean SSRF pivot onto Redis,
  // Postgres and the object store. Internal subscribers opt in explicitly.
  webhooks: {
    allowPrivate: process.env.WEBHOOKS_ALLOW_PRIVATE === 'true',
    timeoutMs: Number(process.env.WEBHOOKS_TIMEOUT_MS ?? 10_000),
    // An endpoint nothing has been delivered to successfully for this long, and
    // that has failed at least `autoDisableMinFailures` times since, is disabled
    // by the health sweep. Without this a dead subscriber is retried forever:
    // every attempt is 5 queue jobs and a delivery row, for a URL that has been
    // answering 500 for weeks (issue #85's residual gap).
    autoDisableAfterDays: Number(process.env.WEBHOOKS_AUTODISABLE_AFTER_DAYS ?? 14),
    autoDisableMinFailures: Number(process.env.WEBHOOKS_AUTODISABLE_MIN_FAILURES ?? 5),
    // <= 0 disables the sweep entirely (the manual routes still work).
    healthSweepIntervalMinutes: Number(
      process.env.WEBHOOKS_AUTODISABLE_SWEEP_INTERVAL_MINUTES ?? 360,
    ),
  },
});

/**
 * Derives the cookie domain from the API host so the web app (a sibling
 * subdomain, e.g. app.signara.innotel.us) receives the session cookies the
 * API sets. Returns '' when the host is localhost, an IP, or a bare single-
 * label host (no shared parent domain to pin).
 */
function deriveCookieDomain(apiUrl: string): string {
  try {
    const host = new URL(apiUrl).hostname;
    const labels = host.split('.');
    // Two labels → already the registrable domain (e.g. example.com); three or
    // more → strip the service subdomain (api. → .signara.innotel.us).
    if (labels.length < 2) return '';
    if (labels.length === 2) return `.${host}`;
    return `.${labels.slice(1).join('.')}`;
  } catch {
    return '';
  }
}

/**
 * Builds the CORS origin allowlist.
 *
 * The web app is served from WEB_URL/APP_URL (e.g. app.signara.innotel.us)
 * but is commonly also reachable at the apex/parent domain of those hosts
 * (https://signara.innotel.us) and at localhost:3000 during development.
 * Requests from any of those origins would be silently blocked by the browser
 * without an allowlisted origin, so all of them are included.
 *
 * `extra` (CORS_ORIGINS) appends operator-defined origins on top of the
 * derived list.
 */
function buildCorsOrigins(extra: string | undefined, webUrl: string, appUrl: string): string[] {
  const origins = new Set<string>();

  const add = (url: string | undefined) => {
    if (!url) return;
    // WEB_URL/APP_URL may themselves hold a comma-separated list of origins.
    for (const entry of url.split(',')) {
      const normalized = entry.trim().replace(/\/$/, '');
      if (!normalized) continue;
      origins.add(normalized);
      const apex = deriveApexOrigin(normalized);
      if (apex) origins.add(apex);
    }
  };

  add(webUrl);
  add(appUrl);
  // Local development: the dev web server on :3000 talking to a local API.
  origins.add('http://localhost:3000');
  origins.add('http://127.0.0.1:3000');

  for (const origin of (extra ?? '').split(',')) {
    const trimmed = origin.trim().replace(/\/$/, '');
    if (trimmed) origins.add(trimmed);
  }

  return [...origins].filter(Boolean);
}

/**
 * Returns the parent-domain origin of a URL (https://app.example.com →
 * https://example.com), or null when the host is already a registrable domain
 * (two labels), a bare host, or an IP address.
 */
function deriveApexOrigin(url: string): string | null {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname;
    // Skip IP addresses and IPv6 literals — they have no meaningful apex.
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) return null;
    const labels = host.split('.');
    if (labels.length < 3) return null;
    return `${parsed.protocol}//${labels.slice(1).join('.')}${parsed.port ? `:${parsed.port}` : ''}`;
  } catch {
    return null;
  }
}

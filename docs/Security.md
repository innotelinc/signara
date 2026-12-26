# Signara — Security Baseline

> Security is a process, not a feature. This document is the operating
> baseline; deviations must be approved and tracked.

## 1. Threat model (summary)

| Asset            | Primary threats                         | Controls                                                                                                               |
| ---------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Signed documents | Theft, tampering, unauthorized download | Envelope encryption at rest, tenant-scoped access, presigned short-lived URLs, SHA-256 checksums, version immutability |
| Signer identity  | Impersonation, replay                   | Authentik MFA, unguessable per-signer tokens, IP/UA capture, optional cert-backed signatures                           |
| Audit trail      | Forgery, deletion                       | Append-only writes (API contract + DB RLS-ready), hashes, export retention                                             |
| Tenant data      | Cross-tenant leakage                    | organizationId scoping at DB + API + search layers; private Compose network boundaries                                 |
| Credentials      | Exfiltration                            | httpOnly/Secure cookies, hashed refresh tokens, hashed API keys, secrets vaulting                                      |

## 2. Authentication & sessions

- **Identity provider:** Authentik (OIDC authorization-code). Tokens validated
  against the JWKS endpoint; issuer and audience verified.
- **Session cookies:** `signara_access` (15 min) / `signara_refresh` (30 d),
  both `HttpOnly`, `Secure` (production), `SameSite=Lax/Strict`.
- **Refresh rotation:** every refresh revokes the previous session; reuse of a
  revoked token is treated as token theft (revoke user sessions).
- **MFA:** enforced at the IdP (Authentik MFA flows); `mfaEnabled` recorded per
  user for reporting.
- **Session revocation:** suspend → revoke all sessions (admin API).
- **Signing sessions:** public but credential-based — tokens are 192-bit
  random (`sgn_...`), never logged, expire with the request, and one view/sign
  per token per signer. The link is normally delivered by email; in-person
  signing lets an operator obtain the same link for a signer who is present, and
  that handover is audited (see § 2).

### The user/guest boundary

Two populations reach Signara, and they are kept separate deliberately:

|            | Signed-in users                             | Signers (guests)                                                                    |
| ---------- | ------------------------------------------- | ----------------------------------------------------------------------------------- |
| Who        | staff, tenants, operators                   | whoever a signing request was addressed to                                          |
| Identity   | Authentik (OIDC) — the only way in          | a per-signer token; no account exists                                               |
| Credential | `signara_access` / `signara_refresh` + JWT  | `sgn_<192-bit random>` (`generateToken()`, base64url, never logged)                 |
| Surface    | every `/api/v1` route except the four below | `GET\|POST /signatures/public/:token{,/sign,/decline,/events}`, web `/sign/[token]` |

The four public routes carry `@Public()` in `signatures.controller.ts` and are the
only ones exempt from `JwtAuthGuard`. What authorizes a guest is the token plus
their own status on the request — one view/sign per token per signer, with IP and
user agent recorded against the event.

**Signers are never Authentik users, and should not be made into any.** Giving an
external party an account in order to receive a signature would pull them into
the identity plane this estate gates every other surface on, for no gain: the
token is already a stronger, narrower credential than a login would be. Recorded
here so it is not "fixed" later.

**A token can also be handed over, and that is audited.** In-person signing
(#88) lets an operator holding `signing.send` fetch a waiting signer's link and
open it on the device being handed over instead of emailing it. The credential is
the same token either way and the signer's room is unchanged, so this does not
widen what a signer may do — but it does mean a signed-in user can obtain a guest
credential, which is worth stating rather than leaving implicit. What keeps it
honest is the record: the handover is its own `HANDED_OVER` event (`INVITED`
would read as an emailed invitation), and the signer is marked `in_person`, which
the signature carries — so the evidence shows that the IP and user agent on an
in-person signature are the _operator's_ device, not the signer's. It is refused
for a signer who may not act yet, and `signerId` is required when a parallel
request releases several signers at once, because guessing could put the device in
the wrong hands.

**The same class of credential can be obtained for the holder's own signature.**
`POST /signatures/self-sign` (roadmap §W2) returns a link for the caller's own
signature — the case where the sender is the signer — and it is deliberately not
the handover: it can only ever address the caller (the signer row is created from
their own identity and then bound to their `userId`, so the session is an OIDC
identity rather than a guest), it cannot be pointed at another signer's row, and
no `HANDED_OVER` event is written, because no device changed hands. The token is
still a guest credential in form, so the signature records IP, user agent and the
content hash exactly as any other signer's does.

### Placed fields a signer fills

A template's placements are copied onto the request at send time and **bound to
the signer who owns them** (`TemplateField.assigneeOrder` → `RequestField.signerId`),
so a signing session exposes only that signer's own fields — never another
signer's. The binding is also an authorization check on write: `sign()` matches
every submitted value against the placements for _that request and that signer_
and refuses an id it does not own, so a guest token cannot fill or overwrite a
value belonging to someone else on the same envelope. Required placements are
enforced in the API, not only in the page: a signature is refused while a required
field is blank. Each captured value carries a `filledAt` timestamp, is stored as
JSON so a checkbox stays a boolean, and is returned per signer in the evidence
report (`GET /signatures/requests/:id/evidence`) together with the count recorded
on the `SIGNED` event. What a signer typed is therefore evidence a reader can see,
not a hidden request parameter.

### There is no password door

Sign-in is OIDC-only, and there is no second way in — not in the API, and not in
the web app, which is the part that would be easy to miss:

- **API:** `auth.controller.ts` exposes `GET login`, `GET callback`, `POST refresh`,
  `POST logout`, `GET me`. There is no password endpoint, and the auth module
  contains no reference to passwords at all.
- **Web:** `apps/web` depends only on `next`, `react`, `react-dom`, and
  `lucide-react` — no auth library — and has **no `app/api` route handlers**, so it
  has no server-side endpoint that could accept a credential. `/login` is an
  interstitial that counts down and sends the browser to the API's OIDC login
  (`apps/web/src/app/login/login-interstitial.tsx`); it renders no form.
- **Asserted, not assumed:** `scripts/verify-sso.py` fails if anything
  password-shaped answers on the flow's entry points, and the manual smoke test
  fails if the deployed login page serves a password input.

## 3. Authorization & RBAC

- Roles (system): `USER`, `MANAGER`, `AUDITOR`, `ADMINISTRATOR`,
  `ORGANIZATION_OWNER`; platform: `PLATFORM_ADMIN`.
- Fine-grained permissions granted via the system `Role → Permission` graph
  (seeded in `packages/database/prisma/seed.ts`).
- Enforcement points: `JwtAuthGuard` (authn), `TenantGuard` (isolation),
  `PermissionsGuard` (authz) — global guards registered in `app.module.ts`.
- Auditors get read-only visibility (`audit.read`, `audit.export`); only
  OWNER/ADMIN manage members; only PLATFORM_ADMIN can administer tenants.

### Operator view vs tenant view

Three layers, each answering a different question, in this order:

| Layer             | Question                                  | Where it lives                                                                                        |
| ----------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| **Entry**         | may this identity use Signara at all?     | Authentik — the `Signara` application's group binding (default group `Signara`)                       |
| **Platform role** | may this user see across tenants?         | `IDP_ADMIN_GROUP` (default `signara-admins`) present in the OIDC `groups` claim → `User.platformRole` |
| **Tenant role**   | what may they do inside one organization? | Prisma `Role` → `Permission` via `Membership` / `WorkspaceMember`, scoped by `TenantGuard`            |

- The **operator view** is `platformRole = PLATFORM_ADMIN`: it is what the `admin`
  module (organizations, users, status, metrics) requires, and `PermissionsGuard`
  short-circuits for it. New users get the least-privilege `USER` role.
- The **tenant view** is the Prisma role graph (`USER`, `MANAGER`, `AUDITOR`,
  `ADMINISTRATOR`, `ORGANIZATION_OWNER`) scoped to one organization. An operator
  administering the platform is not thereby a member of anyone's organization.
- **The two directions are not symmetric.** Authentik decides entry and the
  platform role; it does **not** assign tenant roles, and Signara does **not**
  create Authentik groups. Tenant roles are granted inside Signara.
- `platformRole` is recomputed from the `groups` claim on **every** login
  (`loginWithIdp`), so removing someone from `signara-admins` demotes them at
  their next sign-in instead of leaving a stale grant behind. That is why the
  grant is derived rather than stored as a separate authority.

## 4. Data protection

- **At rest:** documents stored in MinIO under per-tenant prefixes; enable
  SSE-S3 or MinIO KMS-backed encryption, plus bucket versioning. Sensitive
  columns (signing hashes, certificates) protected by `CRYPTO_MASTER_KEY`
  (AES-256-GCM envelope encryption for private key material — see
  `apps/api/src/common/crypto.ts`).
- **PKI custody:** certificate private keys are encrypted at rest and only
  decrypted in-memory at signing time; provider-held keys (Cerulean) never
  enter the platform. Imported keys are proven to match the certificate
  (sign/verify round-trip) before storage. Revocation and expiry are enforced
  at signing time; CRL/OCSP publishing is an extension point.
- **Checksums:** every upload computes SHA-256 stored on `Document` and each
  `DocumentVersion`; signing binds content via SHA-256 over
  `document || signer || request`.
- **In transit:** TLS 1.2+ only, HSTS preload; internal service traffic inside
  the private Docker Compose network.
- **Retention:** configurable; see DisasterRecovery for backup encryption.

## 5. Application hardening

| Control            | Implementation                                                                                  |
| ------------------ | ----------------------------------------------------------------------------------------------- |
| CSP                | `default-src 'self'` + report-uri to `/api/v1/audit/csp-report` (see `main.ts`)                 |
| Headers            | X-Frame-Options DENY, X-Content-Type-Options nosniff, Referrer-Policy, Permissions-Policy, HSTS |
| Rate limiting      | Global 100 req/min/user (env-tunable); tighter limits on auth endpoints                         |
| Input validation   | Global `ValidationPipe` (whitelist + forbid unknown)                                            |
| Error handling     | Unified envelope; no stack traces or internals leaked                                           |
| Upload safety      | Type allowlist (PDF/DOCX/PNG/JPEG/WebP), 50 MB cap, magic-byte validation recommended           |
| Secrets            | Never in code/git; `.env` ignored; use a host secret manager for production                     |
| Cookies            | See § 2                                                                                         |
| Dependency hygiene | npm audit in CI, Dependabot, nightly Grype container scans, SBOM per release                    |

## 6. Secrets management

- Local/Docker: `.env` (gitignored), generated strong secrets via `setup.sh`.
- Production Compose: keep `.env` outside source control and restrict file
  permissions; use a host secret manager where available.
- Rotation: `CRYPTO_MASTER_KEY`, JWT secrets, OIDC client secret, MinIO
  credentials, Redis password, Postgres password. Document rotation procedures
  in the runbook section of DisasterRecovery.md.

## 7. Audit logging

- Every mutating request writes an `AuditLog` row (actor, org, action,
  resource, outcome, IP, UA, duration, `requestId`) via `AuditInterceptor`.
- Signing events are append-only (`SignatureEvent`) with IP/UA/timestamps. The
  only removal is the audited `signing.delete` cleanup of a completed request
  whose document is soft-deleted; sealed artifacts stay in object storage.
- Export: CSV limited to 50k rows; evidence reports include compliance
  statement (eIDAS Art. 25 / ESIGN 15 U.S.C. § 7001).
- Audit rows are never updated by the API; retention configured at DB level.

## 8. Infrastructure security

- Docker images run as **non-root** (`signara` user) with `dumb-init`.
- Compose services use private service networking; publish only the reverse
  proxy and explicitly required administration ports.
- NGINX Proxy Manager: force HTTPS, block common exploits, and apply security
  headers on all five subdomains (see `infra/nginx/npm-proxy-hosts.py`).
- Monitoring endpoints (`/metrics`, `/ready`) are service-internal; the proxy
  denies external access to `/metrics`.

## 9. Compliance mapping (high level)

- **eIDAS / ESIGN** — electronic signatures + timestamped audit trail +
  evidence report. Certificate-backed signatures via
  `SignatureType.CERTIFICATE` (Cerulean/ACME/PKI integration points).
- **SOC 2 / ISO 27001-readiness** — access control, change management (CI/CD +
  release notes), monitoring, backup/DR (see DisasterRecovery.md).
- **GDPR** — data minimization, tenant isolation, deletion workflow
  (`softDelete` + purge job), audit logs for erasure requests.

## 10. Reporting vulnerabilities

**Do not open a public issue.** Email `security@signara.innotel.us` (PGP key
published on the site). Expected response: acknowledgment within 3 business
days; coordinated disclosure in 90 days. Include: version, affected
component(s), repro steps, and impact. Safe harbor: we will not pursue legal
action for good-faith research that avoids data destruction and production
impacts.

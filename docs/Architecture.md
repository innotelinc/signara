# Signara — System Architecture

## 1. Overview

Signara is a self-hosted, multi-tenant digital document signing platform built as
a monorepo of TypeScript applications:

```
                        ┌──────────────────────────────────────────────┐
   browser / signer     │                  Reverse proxy               │
   ───────────────────► │  NGINX Proxy Manager (TLS, WAF)             │
                        └──────┬───────────────┬───────────────┬───────┘
                               │               │               │
                     ┌─────────▼───┐   ┌───────▼────────┐  ┌───▼─────────┐
                     │  apps/web   │   │   apps/api     │  │  Authentik  │
                     │  Next.js    │◄──►│  NestJS +     │◄──►│  IdP (OIDC) │
                     │  (BFF-ish)  │   │  BullMQ        │  │             │
                     └─────────────┘   └───┬─────┬───────┘  └─────────────┘
                                           │     │  jobs
                                   ┌───────▼─┐ ┌─▼────────┐
                                   │  Redis  │ │ BullMQ   │
                                   └─────────┘ └─┬────────┘
                        ┌──────────┬─────────────┼──────────┐
                        ▼          ▼             ▼          ▼
                  ┌─────────┐ ┌────────┐  ┌──────────┐ ┌──────────────┐
                  │Postgres │ │ MinIO  │  │Meilisearch│ │ Observability│
                  │ (Prisma)│ │ (S3)   │  │ (search)  │ │ Prometheus   │
                  └─────────┘ └────────┘  └──────────┘ │ Alertmanager │
                                                       └──────────────┘
```

### Components

| Component           | Technology              | Responsibility                                            |
| ------------------- | ----------------------- | --------------------------------------------------------- |
| `apps/web`          | Next.js 14 (App Router) | UI, signing room, public pages                            |     | `apps/api` | NestJS 10 | REST API (`/api/v1`), RBAC, tenant isolation, workflow engine |
| `packages/database` | Prisma + PostgreSQL     | Schema, migrations, seed                                  |
| `packages/shared`   | TypeScript              | Shared constants and contracts                            |
| Redis / BullMQ      | ioredis / bullmq        | Queues: notifications, signing reminders, audit exports   |
| MinIO               | S3-compatible           | Immutable object storage for documents & signature images |
| Meilisearch         | Meilisearch             | Full-text search over documents (tenant-filtered)         |
| Authentik           | goauthentik             | Identity provider: OIDC/OAuth2, MFA, SAML, SCIM, groups   |

## 2. Multi-tenancy

Tenancy hierarchy:

```
Platform (PLATFORM_ADMIN)
 └── Organization (owner: OWNER)
      ├── Workspaces (visibility: PRIVATE | TEAM | ORGANIZATION)
      │    └── Teams
      ├── Members (roles: OWNER, ADMIN, MANAGER, AUDITOR, MEMBER)
      ├── Documents / Templates / SigningRequests (organizationId scoped)
      └── BillingAccount (1:1)
```

Tenant isolation is enforced at **three layers**:

1. **Schema** — every tenant row carries `organizationId`; FKs cascade within the
   tenant. Audit rows are org-scoped.
2. **API** — the `TenantGuard` rejects requests without a resolved tenant;
   all service queries filter by `organizationId`.
3. **Storage/search** — object keys are prefixed `{orgId}/documents/...` and
   Meilisearch queries are filtered by `organizationId` server-side.

See [AdministrationGuide.md — Tenant isolation](AdministrationGuide.md#tenant-isolation).

## 3. Authentication & authorization

1. User hits `/api/v1/auth/login` → API redirects to Authentik (OIDC
   authorization-code + signed, browser-bound state).
2. Authentik redirects back with a code; the API exchanges it at the token
   endpoint, fetches userinfo, upserts the local `User`, and issues:
   - a short-lived **access JWT** (15 min, HS256, `sub` = local user id)
   - a **refresh token** (30 d) whose SHA-256 (with a browser fingerprint) is
     stored in the `Session` table; stored as httpOnly cookies.
3. Every request: `JwtAuthGuard` verifies the token (JWKS for IdP tokens; local
   secret for Signara tokens) and resolves the active tenant + permission set.
4. `PermissionsGuard` enforces fine-grained RBAC from the system `Role →
Permission` graph; platform admins (IdP group `signara-admins`) bypass checks.
5. Machine clients authenticate with `X-API-Key` (hashed at rest, revocable).

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as Signara API
    participant AK as Authentik
    B->>A: GET /auth/login
    A-->>B: 302 → authorize?client_id=...
    B->>AK: login + consent
    AK-->>B: 302 → callback?code=...
    B->>A: GET /auth/callback?code=...
    A->>AK: POST /token (code exchange)
    AK-->>A: tokens + userinfo
    A->>A: upsert User, issue access+refresh, create Session
    A-->>B: 302 → app + httpOnly cookies
```

## 4. Signing workflow (domain core)

```
createRequest(documentId, signers[], mode)
  │  validates document + signers (1..50, unique emails)
  ├─ SEQUENTIAL: signer[0]=INVITED, rest=PENDING (next unlocks on sign)
  └─ PARALLEL:   all signers INVITED
  │  → SignatureEvent(CREATED, INVITED)
  │  → enqueue 'signing' jobs (invite emails)
signer opens /sign/{token}
  → publicSession(token)   [token = credential, 404 when void/canceled/expired]
  → records VIEWED event (IP, UA)
sign(token, {...})          [role != CC, sequential turn respected]
  → SHA-256 over document bytes||signer||request (content binding)
  → Signature row (type, certificateSerial?, hash, IP, UA)
  → Event(SIGNED); advanceWorkflow()
     - all signed → request COMPLETED, document COMPLETED
     - sequential → next signer INVITED + email
decline(token) → Event(DECLINED); sequential requests pause (IN_PROGRESS)
remind()       → 1x/24h per signer; enqueues reminder job
evidenceReport() → full envelope: events, hashes, IPs, timestamps, statement
```

Workflow rules (`WorkflowRule` — APPROVE/ROUTE/REQUIRE/NOTIFY) layer conditional
routing on top of the linear flow; the rule engine evaluates `condition` JSON
against signer/signature state.

### 4.1 Certificate-backed signing (advanced)

Certificate-backed signatures are layered onto the same `sign(token, …)` flow:

```
sign(token, { type: CERTIFICATE, certificateId, certificateSerial, signatureValue? })
  → CertificatesService.signWithCertificate()
     1. load cert (tenant-scoped, ACTIVE, unexpired)
     2. bind identity: cert.email == signer email OR cert.userId == signer
     3. signature: server-held key → sign digest (RSA/ECDSA); provider-held key
        → caller supplies signatureValue, verified against the cert public key
     4. snapshot identity assurance → stored on the Signature row (JSONB)
  → Signature(type=CERTIFICATE, certificateId, certificateSerial, signatureValue,
              signatureFormat, cryptoAlgorithm, identityAssurance)
```

Providers live under `apps/api/src/modules/certificates/providers/` behind a
common interface with three implementations:

| Provider         | Kind           | Flow                                                                                                                      |
| ---------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------- |
| **ACME**         | `ACME`         | RFC 8555 issuance via `acme-client` (Let's Encrypt, ZeroSSL, enterprise ACME CAs); DNS-01 preferred for email-bound certs |
| **Cerulean**     | `CERULEAN`     | config-driven REST signature service (signatureValue supplied at signing time; the key never leaves the provider)         |
| **Internal PKI** | `INTERNAL_PKI` | import existing cert + (optional) private key from an enterprise CA; key encrypted at rest                                |

Key material is envelope-encrypted with AES-256-GCM under `CRYPTO_MASTER_KEY`
(`privateKeyEnc` on `SigningCertificate` — never stored in the clear; the
provider client secrets come from env, see `Deployment.md`). The identity
assurance model (0–100 score from certificate validity, identity match,
account verification, MFA, revocation checking, and DV/OV/EV validation) is
documented in `identity-assurance.ts` and surfaced in evidence reports.

### 4.2 Signer checks, tamper-evident trail and sealing

**Hash-chained audit trail.** Every `SignatureEvent` row gets a per-request
`sequence`, the `prevHash` of the row before it, and a `rowHash` computed as
SHA-256 over the previous hash and a canonical JSON form of the row (`id`,
`requestId`, `signerId`, `type`, `metadata`, `ipAddress`, `userAgent`,
`createdAt` in ISO form, `sequence`). Writes take a transaction-scoped advisory
lock on the request (`pg_advisory_xact_lock`), so concurrent signers cannot
fork the chain. Rows written before the chain existed keep `sequence = NULL`
and are reported as `legacyEvents` rather than failing verification.
`verifyEventChain` recomputes the chain; `getRequest`, `evidenceReport` and the
public verify endpoint all report `auditIntegrity` (intact or the first broken
sequence) and an `auditFingerprint` over the chain.

**Signer identity checks.** `SignerCheck` holds an optional access code
(scrypt hash with salt, 5 attempts then a 15-minute lock), an optional emailed
6-digit one-time code (HMAC-SHA256 under `JWT_ACCESS_SECRET`, 10-minute life,
5 attempts, one send per minute), and the satisfied methods. While a required
check is not satisfied, `publicSession` returns a gated session with no
download link, no placed fields and `allowsSigning: false`, and `sign` /
`decline` refuse the request. A passed check records a `VERIFIED` event.

**Sealing.** When signing completes a request, `advanceWorkflow` calls
`DocumentSealService.finalizeRequest` after the status update; a sealing
failure is logged and never blocks the signature, and
`POST /signatures/requests/{id}/finalize` retries it. The service builds the
evidence (summary, signers, consent, checks, fields, chained audit trail,
constraint fingerprint), creates or reuses the organization's self-signed seal
identity (stored in `SigningCertificate` with its private key encrypted under
`CRYPTO_MASTER_KEY`), appends certificate pages to the PDF, seals the PDF and
the standalone audit certificate with CMS/PAdES (`pdf-seal.ts`, optionally
RFC 3161 timestamped when `SEAL_TIMESTAMP_URL` is set), stores both in MinIO
under `{orgId}/signed/{requestId}/`, and records `sealedPdfKey`,
`sealedPdfSha256`, `certificatePdfKey`, `evidenceSha256` and `finalizedAt` on
the request. `GET /signatures/requests/{id}/download?artifact=signed|certificate`
returns short-lived presigned links.

**Public verification.** `POST /verify` looks up a request by
`sealedPdfSha256` or `evidenceSha256` and returns only the file kind, request
title/status/completion time, original document hash, signer count and chain
result; no emails, user IDs or organization details. A file changed after
sealing hashes differently and does not match.

**Sender controls.** `PATCH /signatures/requests/{id}/signers/{signerId}`
corrects a name or email on an active request: a changed email rotates the
signing token, resets passed checks, sends a fresh invitation and records a
`SIGNER_CORRECTED` event. `POST /signatures/requests/{id}/copy` clones the
signers, order, mode, message, field placements and check settings into a fresh
request with cleared field values and new tokens.
`POST /templates/from-request/{requestId}` saves the placements and signer
order as a reusable template.

## 5. Storage model

- **PostgreSQL** — relational state (Prisma, schema in
  `packages/database/prisma/schema.prisma`, ERD in `docs/er-diagram.md`).
- **MinIO** — immutable objects: `{orgId}/documents/{uuid}.pdf`. Download URLs
  are short-lived presigned links (15 min). Uploads are streamed via the API
  (50 MB limit) and checksummed (SHA-256) before persistence.
- **Document versions** — every upload creates an immutable `DocumentVersion`;
  the current pointer lives on `Document.fileKey`.
- **Redis** — BullMQ queues (`notifications`, `signing`, `audit`) + rate-limit
  counters. Redis is not a source of truth; queue loss only delays delivery.

## 6. Jobs & async processing

| Queue           | Jobs                                       | Worker                                                            |
| --------------- | ------------------------------------------ | ----------------------------------------------------------------- |
| `notifications` | send-email, send-sms                       | `NotificationProcessor` (EmailService deliver → DELIVERED/FAILED) |
| `signing`       | send-signing-invite, send-signing-reminder | `SigningProcessor` (EmailService sends invite/reminder)           |
| `audit`         | export-render                              | (extend as needed)                                                |

Workers retry with exponential backoff (5 attempts). For scale-out, run the
`JobsModule` as a separate process; the queue names are stable.

Outbound email goes through `MailerModule` (`EmailService`, nodemailer) using
`SMTP_*` configuration — brand-colored invites/reminders for `signing`, plain
notification digests for `notifications`. SMTP is optional: when
`SMTP_HOST` is unset the workers log and skip sending, which keeps local
development dependency-free (see Deployment.md § SMTP).

## 7. Observability

- **Metrics**: `/metrics` (prom-client) — HTTP totals/duration, queue gauges.
- **Logs**: structured JSON (NestJS Logger) to stdout, bounded by each
  container's `json-file` log config (50 MB × 10), correlatable via the
  `requestId` on every line — `docker compose logs` is the log store.
- **Alerts**: `infra/monitoring/prometheus/rules.yml` — API failures,
  queue failures, certificate expiration, storage, backup, database.
- **Queries**: Prometheus's own UI and query API (loopback only); there is no
  dashboards or log-search service in the stack.

## 8. Security boundaries

- TLS terminated at proxy + HSTS (see `Security.md`).
- Crypto: master key in env (`CRYPTO_MASTER_KEY`) for envelope encryption of
  sensitive fields; signing hashes SHA-256; refresh-token hashing SHA-256.
- Rate limiting: global + per-route (logins stricter).
- Signer tokens: `sgn_` + 192-bit random; single-use credential; no auth cookies.

## 9. Deployment topology

Signara is deployed with Docker Compose on a self-hosted host. NGINX Proxy
Manager provides public TLS termination, hostname routing, and certificate
renewal. For larger installations, place the Compose host services behind
managed PostgreSQL, Redis, or S3-compatible storage without changing the API
contracts.

See [Deployment.md](Deployment.md) for the supported deployment procedure.

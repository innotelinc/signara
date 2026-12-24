<div align="center">

# ✍️ Signara — Secure Every Signature.

**Open-source digital document signing & agreement management — self-hosted, multi-tenant, Authentik-native.**

Signara is a modern replacement for proprietary e-signature platforms (DocuSign, Adobe
Sign, OpenSign) that gives you **complete ownership, privacy, security, compliance,
extensibility, and enterprise-grade infrastructure**. Self-hosted by default.
Multi-tenant by design. Runs on the battle-tested open-source stack of **Next.js, NestJS,
PostgreSQL, Redis, MinIO, and Meilisearch**.

[![CI](https://github.com/innotelinc/signara/actions/workflows/ci.yml/badge.svg)](https://github.com/innotelinc/signara/actions/workflows/ci.yml)
[![Conformity](https://github.com/innotelinc/signara/actions/workflows/conform.yml/badge.svg)](https://github.com/innotelinc/signara/actions/workflows/conform.yml)
[![Release](https://github.com/innotelinc/signara/actions/workflows/release.yml/badge.svg)](https://github.com/innotelinc/signara/actions/workflows/release.yml)
[![Latest release](https://img.shields.io/github/v/release/innotelinc/signara?color=16a34a)](https://github.com/innotelinc/signara/releases)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0--or--later-brightgreen.svg)](LICENSE)
[![Theme: Unity](https://img.shields.io/badge/theme-Unity-6366f1)](https://github.com/innotelinc/innotel-platform-stack/blob/main/standards/unity/README.md)

</div>

> **About Signara** — the open-source e-signature and agreement platform you host yourself:
> unlimited envelopes, documents on your own S3/MinIO storage, full audit trails, and
> Authentik as the native identity provider — with signing workflows, templates, approval
> routing, and an AI assistant built in. **Landing page:** [innotelinc.github.io/signara](https://innotelinc.github.io/signara)

---

## Why Signara

| Problem                                      | Signara answer                                                        |
| -------------------------------------------- | --------------------------------------------------------------------- |
| Proprietary lock-in and per-envelope pricing | Open source, self-hosted, unlimited envelopes                         |
| Documents stored on someone else's servers   | Your MinIO/S3 storage, your encryption keys                           |
| Opaque audit trails                          | Hash-chained audit trail, sealed copies, public hash verification     |
| Identity you don't control                   | Authentik as the native IdP — OIDC, OAuth2, SAML, SCIM, MFA, RBAC     |
| Single-tenant SaaS limitations               | Organizations → Workspaces → Teams with delegated admin               |
| No automation                                | Templates, sequential/parallel routing, approval workflows, API-first |

## Feature overview

- **Document management** — PDF/DOCX/image uploads, version history, secure storage, metadata.
- **Signature workflows** — single, multi, sequential, and parallel signers; approval routing;
  conditional workflows.
- **Templates** — reusable fields, variable replacement, dynamic data injection.
- **Identity verification** — email verification, MFA, Authentik identity validation,
  certificate-based signing, optional KYC integrations.
- **Tamper-evident audit trail** — every event is SHA-256 hash-chained to the one before it.
  Evidence reports and request details recompute the chain and flag the first changed event.
- **Signer identity checks** — require an access code the sender hands over separately
  (scrypt-hashed), an emailed 6-digit one-time code (HMAC-checked), or both before a signer can
  open the document.
- **Sealed copies and public verification** — a completed request is sealed as a PAdES-signed
  PDF copy beside a standalone, sealed audit certificate, using a self-signed per-organization
  seal certificate. Anyone can check a file by its SHA-256 hash at `/verify`.
- **Signing experience** — type or draw a signature, confirm ESIGN/UETA consent (recorded on the
  signer), and decline with a reason.
- **Sender controls** — correct a signer's email or name after sending (old link stops working,
  fresh invite), copy a request into a new one, save a request as a template, download the sealed
  copy or certificate, and re-seal.
- **Audit trails** — complete signing history, IP tracking, timestamp validation, signature
  evidence reports.
- **Notifications** — email/SMS, reminder schedules, escalation workflows.
- **Collaboration** — teams, organizations, workspaces, shared templates and documents.
- **AI assistant** — contract summarization, risk detection, missing-field detection, template
  generation, plain-language explanations.
- **Certificate integration** — Cerulean, ACME, enterprise PKI, internal CAs.

## 🚀 Quick start

```bash
cp .env.example .env              # then edit values (or let setup.sh generate secrets)
./setup.sh                        # validates prerequisites, starts stack, migrates DB
```

Or step by step (development):

```bash
npm install
docker compose -f docker-compose.dev.yml up -d --build
npm run db:migrate
npm run db:seed
```

Then open http://localhost:3000 (web), http://localhost:8000/api/v1 (API + Swagger).

### Production — Docker Compose

```bash
./setup.sh --production           # generates .env + migrates production stack
```

For automatic DNS, NGINX Proxy Manager hosts, and Cerulean-managed wildcard TLS, set
`CERULEAN_DNS_API_URL`, `CERULEAN_ADMIN_PASSWORD`, `CERULEAN_BASE_DOMAIN`,
`CERULEAN_ZONE`, and the host's LAN address in `.env`, then run:

```bash
./setup.sh --production --with-cerulean
```

Cerulean permanently uses the public WAN IPv4 address for Signara DNS A records and the
host LAN IPv4 address only for NPM upstreams; Docker addresses are rejected. The current
WAN IP is checked on every normal provisioning run and persisted in `.env` for
auditability. Prior A/CNAME records for the four Signara hosts are removed before the
single WAN A record is created. See [docs/Deployment.md](docs/Deployment.md) for Compose
deployment, Cerulean, ingress, TLS, backups, and operations.

## Technology stack

| Layer         | Technology                                                      |
| ------------- | --------------------------------------------------------------- |
| Frontend      | Next.js 14, TypeScript, TailwindCSS, shadcn/ui-style components |
| Backend       | NestJS 10, TypeScript                                           |
| Data          | PostgreSQL (Prisma ORM), Redis                                  |
| Storage       | MinIO / S3-compatible                                           |
| Search        | Meilisearch                                                     |
| Jobs          | BullMQ (Redis queues)                                           |
| Identity      | Authentik (OIDC / OAuth2 / SAML / SCIM / MFA)                   |
| Observability | Prometheus, Alertmanager                                        |
| Deployment    | Docker Compose (dev + prod), NGINX Proxy Manager                |

## 📚 Documentation

| Document                                                   | Purpose                                        |
| ---------------------------------------------------------- | ---------------------------------------------- |
| [docs/Architecture.md](docs/Architecture.md)               | System design, components, data flows          |
| [docs/Security.md](docs/Security.md)                       | Security baseline, threat model, hardening     |
| [docs/Deployment.md](docs/Deployment.md)                   | Compose, Authentik, NGINX, backups             |
| [docs/DeveloperGuide.md](docs/DeveloperGuide.md)           | Local dev, conventions, testing                |
| [docs/API.md](docs/API.md)                                 | API overview + OpenAPI usage                   |
| [docs/Webhooks.md](docs/Webhooks.md)                       | Outbound webhooks: events, signatures, retries |
| [docs/UserGuide.md](docs/UserGuide.md)                     | End-user workflows                             |
| [docs/AdministrationGuide.md](docs/AdministrationGuide.md) | Tenant/billing/monitoring admin                |
| [docs/DisasterRecovery.md](docs/DisasterRecovery.md)       | RPO/RTO, restore drills, runbooks              |

The interactive API reference is served by the API itself (dev:
http://localhost:8000/api/v1/docs); the full OpenAPI 3.0.3 spec lives in
[openapi/openapi.yaml](openapi/openapi.yaml).

## Repository layout

```
signara/
├── apps/
│   ├── web/                    # Next.js frontend (apps/web)
│   └── api/                    # NestJS backend (apps/api)
├── packages/
│   ├── shared/                 # Shared DTOs, enums, constants
│   └── database/               # Prisma schema, migrations, seed
├── openapi/                    # Complete OpenAPI 3.0.3 specification
├── infra/
│   ├── cerulean/               # Cerulean DNS/NPM/TLS reconciliation
│   ├── monitoring/             # Prometheus rules, Alertmanager
│   ├── nginx/                  # Legacy direct NGINX Proxy Manager automation
│   └── backup/                 # Backup & restore scripts
├── docs/                       # Architecture, Security, Deployment, API, guides...
├── signudoc/                   # Upstream SignuDoc app, imported as-is (not a workspace)
├── .github/workflows/          # CI, security, image publishing, manual smoke checks
├── docker-compose.dev.yml      # Full local stack
├── docker-compose.prod.yml     # Production stack
└── setup.sh                    # One-shot provisioner
```

### SignuDoc

`signudoc/` is the upstream [SignuDoc](https://github.com/NYLLON-SOFTWARE/signudoc)
app (v0.10.0), imported as-is. It keeps its own `package.json`, lockfile, database
migrations, tests and docs, and is separate from the Signara workspaces and
Compose stack. To run it locally:

```bash
cd signudoc
npm ci
cp .env.example .env.local
npm run db:migrate
npm run dev
```

`npm run db:migrate` expects a Postgres server at the `DATABASE_URL` in
`.env.local` (`npm run db:start` starts one with Docker). SignuDoc's own GitHub
Actions files under `signudoc/.github/workflows/` do not run from this repository;
use [signudoc/README.md](signudoc/README.md) and
[signudoc/docs/development.md](signudoc/docs/development.md) for its guides.

## Development

```bash
npm install
make db-generate && make db-migrate && make db-seed
make dev     # API on :8000, web on :3000, with the rest of the stack via `make up`
```

See [docs/DeveloperGuide.md](docs/DeveloperGuide.md).

## Hosted landing page

The static project landing page is published through GitHub Pages at
[https://innotelinc.github.io/signara/](https://innotelinc.github.io/signara/). It is
maintained in [web/landing/index.html](web/landing/index.html) and deployed by
[.github/workflows/pages.yml](.github/workflows/pages.yml). The production Signara
application remains deployed separately with the operator-run Docker Compose flow.

## Automation and deployment

GitHub Actions run lint, tests, CodeQL and dependency scanning, validate Compose, and
publish container images with SBOMs. They do not connect to or deploy any server.

Deploy on the target host with the regular operator workflow:

```bash
git clone https://github.com/innotelinc/signara.git signara
cd signara
./setup.sh --production
```

Use `./setup.sh --production --with-cerulean` when Cerulean should provision DNS, NGINX
Proxy Manager hosts, and TLS. The optional manual smoke workflow can verify a deployed API
URL after setup; it does not perform deployment.

## Community & contribution

- Report issues: https://github.com/innotelinc/signara/issues
- Contributing: [CONTRIBUTING.md](CONTRIBUTING.md) (see also [docs/DeveloperGuide.md](docs/DeveloperGuide.md))

## Security

Found a vulnerability? Do **not** open a public issue. See [docs/Security.md](docs/Security.md)
for the responsible-disclosure policy.

---

_Signara — Secure Every Signature. © 2026_

## 🏛️ Platform stack

Signara is the ecosystem's **DocumentOps** platform — document signing, agreements, audit trails, and compliance evidence in the
[**Innotel Platform Stack**](https://github.com/innotelinc/innotel-platform-stack) — the
canonical single-responsibility architecture where Authentik owns identity, Cerulean Vault owns
secrets, Cerulean owns trust, ONYX owns storage, Magnate owns revenue, NPM Edge owns the edge, and every other
platform is a business function that consumes them. See
[docs/stack.md](docs/stack.md) for this platform's owns/consumes boundaries and its
Cerulean Vault secret setup.

## License

Signara is licensed under the GNU Affero General Public License v3.0 or later (AGPL-3.0-or-later). See [LICENSE](LICENSE) for the full text.

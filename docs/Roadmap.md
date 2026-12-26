# Signara Roadmap

**Status:** Plan v2 — 2026-09-15
**Owner:** Innotel
**Supersedes:** the forward-looking half of `innotelinc/sign` `CONVERGENCE.md` v1
(the historical record there stays; this document owns what happens next)

---

## 1. Status at a glance

|                                   | State                                                      | Evidence                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Signara (target)**              | Running, healthy                                           | `signara-{api,frontend,postgres,redis,minio,meilisearch}` up, api + frontend healthy                                                                                                                                                                                                                                                                                                    |
| **`sign.innotel.us`**             | **Serves Signara** since 2026-09-15                        | NPM host retargeted to `192.168.1.46:3000`; legacy `/api/` location dropped                                                                                                                                                                                                                                                                                                             |
| **Sign Platform (OpenSign fork)** | **Gone, not merely retired**                               | `192.168.1.11` answers no ICMP and nothing on `:3000`, `:8080`, `:27017`; no `sign-platform*` container or volume exists on this host                                                                                                                                                                                                                                                   |
| **Legacy data**                   | **Presumed lost — unverified**                             | The backup script lived only on `.11` (`/usr/local/bin/sign-platform-backup.sh`), was never committed to the repo, and no archive exists on this host. §6                                                                                                                                                                                                                               |
| **Storage**                       | **onyx-objectstore; MinIO demoted to rollback**            | API reads the `SIGNARA_S3_*` profile; 12 objects migrated and hash-verified; `signara-minio-1` stopped, `--profile legacy-storage` brings it back                                                                                                                                                                                                                                       |
| **Onyx object store**             | **SigV4, deployed, and pinned to AWS's published vectors** | `services/objectstore/sigv4.go` verifies `AWS4-HMAC-SHA256` header auth _and_ presigned URLs; `sigv4_test.go` pins the key derivation to the published AWS vector. `storage.contract.spec.ts` runs put → stat → presign → fetch → delete through minio-js against a standalone build: **6/6** (2026-09-15). HTTP Basic is still accepted so an existing deployment survives the upgrade |
| **Identity**                      | Authentik-native, OIDC-only                                | `auth` module exposes `login`/`callback`/`refresh`/`logout`/`me` — **no password endpoint exists** (the posture the rest of the estate was moved to today)                                                                                                                                                                                                                              |
| **Sign-in test**                  | Passing                                                    | `scripts/verify-sso.py` — member signs in and `/auth/me` names them; an outsider is refused by the application's group binding; no password endpoint                                                                                                                                                                                                                                    |

**One sentence:** the cutover already happened — Signara serves the public URL — so
the remaining work is not "move off OpenSign", it is "finish Signara": close the
parity gaps, get storage onto Onyx, decide what to do about the history that was
on a box that no longer exists, and put the zone's own tests and runbooks behind
it.

## 2. What "converged" means

Per the federation rule — _Cerulean owns trust, Onyx owns storage, Magnate owns
revenue, NPM Edge owns the edge_ — convergence is complete when:

1. Signara is the **only** e-signature stack; no `sign-platform` repo, image,
   volume, DNS name, proxy host or document reference survives. (The `sign`
   repository itself survives as an archived, read-only historical record —
   that is the recorded past, not a deployable second stack.)
2. Every public name it serves is **Authentik-only** (no local credential path),
   and that claim is backed by a committed test, like the other zones.
3. Documents, signatures and audit evidence live in the **Onyx** object store,
   not in a bundled MinIO that only this host can see.
4. Its history is either **migrated** into Signara or **explicitly written off**
   with a decision recorded — never left ambiguous.
5. It has backups, a restore drill and a DR runbook that have actually been
   exercised.

## 3. Workstreams

Each workstream has an exit criterion that can be checked, not judged.

### W1 — Identity & tenancy (P1)

Authentik-native identity is in place; what is missing is the estate-level
proof and the tenant model's edges.

- [x] `scripts/verify-sso.py` in the signara repo (**done 2026-09-15**),
      modeled on the three zone tests committed the same day (cerulean / capstone /
      monarch). It drives the API's real flow — `GET /api/v1/auth/login` → Authentik
      → `GET /api/v1/auth/callback` → refresh cookie → bearer → `/api/v1/auth/me` —
      asserts the callback bound the flow with `signara_oidc_state` and issued both
      auth cookies, asserts an identity outside the bound `Signara` group is refused
      at authorization, and asserts there is no password endpoint. Exit codes 0/1/2.
      The token it needs to mint identities comes from Cerulean's `.env` (the trust
      layer) unless `AUTHENTIK_BOOTSTRAP_TOKEN` is set, overridable with
      `AUTHENTIK_ENV_FILE`.
- [x] **No break-glass password path — confirmed 2026-09-20, both sides.** The API
      exposes only `login`/`callback`/`refresh`/`logout`/`me` and the auth module
      mentions passwords nowhere. The web app is the part that was unverified: it
      depends on `next`/`react`/`react-dom`/`lucide-react` only — no auth library —
      and has **no `app/api` route handlers**, so there is no route that could
      accept a credential; `/login` is an interstitial that sends the browser to
      the API's OIDC login. Now recorded in `docs/Security.md` and asserted on the
      running deployment by the smoke test, not just read once.
- [x] **Role model documented 2026-09-20** (`docs/Security.md` §3): entry is the
      Authentik application's group binding; `IDP_ADMIN_GROUP` (default
      `signara-admins`) in the OIDC `groups` claim maps to `User.platformRole` and
      gives the **operator** view (`admin` module, `PermissionsGuard`
      short-circuit, least-privilege `USER` otherwise); the **tenant** view is the
      Prisma `Role`/`Permission` graph via `Membership`/`WorkspaceMember`, scoped by
      `TenantGuard`. Written down explicitly because the asymmetry is the
      surprising part: Authentik never assigns tenant roles, and Signara never
      creates Authentik groups.
- [x] **Signers are token-bearing guests, decided and recorded 2026-09-20.**
      `sgn_<192-bit>` on the four `@Public()` routes (`GET|POST
/signatures/public/:token{,/sign,/decline,/events}`) plus web `/sign/[token]`;
      never Authentik users, and `docs/Security.md` §2 says why that is deliberate
      so nobody "fixes" it later.

**Exit:** the verify script passes in CI/locally, and the guest-vs-user boundary
is written down in `docs/Security.md`. — **met 2026-09-20**: §2 now carries the
user/guest boundary table and the "no password door" evidence; verify-sso.py was
re-run green against the live deployment the same day. **W1 is closed.**

### W2 — Feature parity with OpenSign (P1)

The old platform is gone, so parity is now about **not losing a capability a
user may still expect**, not about running two systems in parallel. The
checklist below is a starting inventory taken from the API surface on
2026-09-15. **Filed 2026-09-15 as issues #81–#92** (one per gap and per
"decide" row; the shipped rows have none). The issues carry the product
statements — the bodies name no internal host or address, because the repository
is public — so this table stays the internal view and the tracker is the working
one.

The reference the rows are measured against is [`docs/OpenSignParity.md`](OpenSignParity.md),
harvested from the fork on 2026-09-20 before it was frozen: the field vocabulary
#81 has to cover (and the behaviors its strings imply), the request and
completion mail subjects and bodies #83 has to keep, and the certificate layout
#84 has to match. Nothing in it is a code port — only what a user saw.

| Capability                                     | Evidence in Signara today                                                                                                                                                                                                                                                                                  | Gap to close                                                                                                                                  |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Upload / versions / download                   | `documents` controller: `upload`, `:id`, `:id/download`, `:id/versions`                                                                                                                                                                                                                                    | —                                                                                                                                             |
| Templates + fields                             | `templates` module; web `/templates`, `/templates/new`, `/templates/[id]`; `TemplateField` model + `assigneeOrder`, `RequestField` placements, and a signing room that renders and records what each signer must fill **landed 2026-09-21** (#81)                                                          | placement reaches the signer and the evidence end to end, in every type but attachments                                                       |
| Send for signature (sequential/parallel)       | `signatures`: `POST /requests`, `GET /requests`, `:id/cancel`, `:id/remind`, `:id/evidence`                                                                                                                                                                                                                | —                                                                                                                                             |
| Sign your own document                         | `POST /signatures/self-sign` creates the request with the caller as its only signer, copies the chosen template's placements onto it so those fields are collected, and returns the link to open; web **Sign yourself** on the document page (with the template picker) — **landed 2026-10-12**            | —                                                                                                                                             |
| Guest signing without an account               | `/sign/[token]`, `POST /signatures/public/:token/sign`                                                                                                                                                                                                                                                     | —                                                                                                                                             |
| Reminders / escalation                         | `:id/remind`, `WorkflowRule`, and a scheduled sweep (`sweepDueReminders`, repeatable `signing` queue job) — **landed 2026-09-20** (#82)                                                                                                                                                                    | —                                                                                                                                             |
| Completion email                               | `mailer` module + `email-templates.ts`; `Notification` model                                                                                                                                                                                                                                               | keep the sender identity so deliverability doesn't regress                                                                                    |
| Audit trail                                    | `SignatureEvent` + `AuditLog`; `GET /audit/export`                                                                                                                                                                                                                                                         | —                                                                                                                                             |
| Certificate of completion / evidence           | `certificates` module (`provision`, `verify`, `revoke`, `:id`), `GET /signatures/requests/:id/evidence`                                                                                                                                                                                                    | confirm the certificate layout matches what signers were shown before                                                                         |
| API for integrators                            | `api-keys` module, `openapi/`; outbound webhooks (`webhooks` module, `docs/Webhooks.md`) — **landed 2026-09-20** (#85), verified live on the deployment (a real `request.viewed` delivered and the signature recomputed `OK` by an independent receiver; a failing subscriber retried on 2s→4s→8s backoff) | webhook deliveries are queued and retried, but nothing consumes `WebhookDelivery` to auto-disable an endpoint that has failed for weeks       |
| Bulk send                                      | —                                                                                                                                                                                                                                                                                                          | **no bulk endpoint**; OpenSign had one. Deliberate or not, decide                                                                             |
| Branding per tenant                            | `Setting` model, `organizations` module                                                                                                                                                                                                                                                                    | per-org logo/sender templates                                                                                                                 |
| In-person signing                              | `POST /signatures/requests/:id/in-person-session` returns a waiting signer's link for an operator to open on the device being handed over; web "Sign in person" on the request row, and a delivery choice in the send wizard — **landed 2026-09-21** (#88)                                                 | —                                                                                                                                             |
| Cloud-storage imports (Drive/Dropbox/OneDrive) | —                                                                                                                                                                                                                                                                                                          | decide; Onyx is the destination, so these are _sources_ only                                                                                  |
| SMS / WhatsApp delivery                        | —                                                                                                                                                                                                                                                                                                          | decide; email-only is defensible, but say so                                                                                                  |
| i18n                                           | `public/locales/` with 7 catalogs (de, en, es, fr, hi, it, kr) harvested from the retired fork, wired through `web/src/lib/i18n/`                                                                                                                                                                          | the harvested catalogs describe OpenSign's screens, not Signara's newer ones — extract the remaining strings into keys as screens are touched |
| Billing                                        | `billing` module (`plans`, `subscriptions`, `invoices`, `usage`)                                                                                                                                                                                                                                           | align with Magnate as the revenue owner (the estate rule) rather than a second billing system                                                 |
| Admin/ops view                                 | `admin`: orgs, users, status, `metrics`                                                                                                                                                                                                                                                                    | —                                                                                                                                             |

**Exit:** every row is either **shipped**, **decided out of scope with a reason**,
or **scheduled** — nothing is "unknown". Status: 11 rows shipped (upload,
versions, download; send for signature; guest signing; audit trail; admin/ops;
reminders — #82, 2026-09-20; outbound webhooks — #85, 2026-09-20; in-person
signing — #88, 2026-09-21; templates + fields — #81, 2026-09-21; sign your own
document — 2026-10-12, **no issue**: it was not in the 2026-09-15 inventory),
**8 still filed as issues #83–#87, #89–#92** — 5 gaps and 3 decisions (bulk send,
cloud-storage import, SMS/WhatsApp), plus the billing question in §8.
Two tracker premises were stale and are corrected on the issues: #91 (the
locales exist — 7 catalogs shipped 2026-09-20) and #82 (the manual reminder was
also sending the _invite_ template, because the enqueued job never said it was a
reminder).

**What in-person signing covers, and what it deliberately does not (#88).** An
operator with `signing.send` obtains a signer's signing link and opens it on the
device being handed over, so nothing is emailed — `sendInvites: false` used to be
a dead end, because there was no way to hand anyone the link. The room the signer
sees is the ordinary guest session, unchanged. Three choices are deliberate: the
handover is its own `HANDED_OVER` audit event and **not** an `INVITED` one, so the
trail cannot read a handover as an emailed invitation; the signer is marked
`in_person` and the signature carries it, so the evidence shows that the IP and
user agent on that signature are the _operator's_ device; and a signer whose turn
has not come is refused here rather than handed a link that opens onto "not your
turn". One limit worth stating: a signer's address is still required, because it
is the identity record the content hash binds and the mailbox a completion notice
would use — so "no email round trip" means no invitation is _delivered_, not that
Signara learns nothing about who signed.

**What #81 turned out to be, and what it now covers.** The row read "verify the
field-placement editor covers every OpenSign field type", and the vocabulary was
the small half: 12 of OpenSign's 18 catalog types were placeable. The editor was
**inert**. A placement was saved to `TemplateField` and nothing read it;
`Document.templateId` existed but no code path ever wrote it, so documents were
uploaded with no template link; `fieldsForDocument()` returned `[]` behind a
comment calling itself a placeholder; and the signing room declared
`requestedFields: unknown[]` and never read it. A signer saw a PDF and a Sign
button — no placed field ever reached them, and no placed value ever entered the
evidence.

The missing decision was **which signer owns a placed field**: `TemplateField`
had a `key` but no signer binding, while OpenSign assigned every widget to one, so
hydration was ambiguous until it was settled. It is now a property of the
placement (`TemplateField.assigneeOrder`, by the request's signer order), and at
send time the placements are **copied** onto the request as `RequestField` rows
bound to concrete signer rows. A copy, not a reference: `TemplatesService.update`
replaces a template's fields wholesale, and a live request's placements — and a
signed request's evidence — must not be rewritten by someone editing the template
afterwards. A field aimed at a signer the request does not have **refuses the
send** rather than being silently dropped, which is the failure mode this row was
really about.

What a signer now sees and what the evidence now holds: the room renders their
fields by type (text, name, e-mail, phone, date, checkbox, dropdown, address,
initial, signature, company, job title, custom), marks required ones, and will not
record a signature while a required one is blank — enforced in the API as well as
the page. Values are stored as JSON, so a checkbox stays a boolean rather than a
flattened string, and each carries a `filledAt` timestamp; the evidence report
returns them per signer and the SIGNED event records how many were captured.
**One type is deliberately still short of end-to-end: `ATTACHMENT`.** It can be
placed and saved, the editor marks it as not yet collectable, and a request using
it is refused at send time with that reason. Collecting an uploaded file into a
request is its own piece of work — retention, scanning, access to the stored file
— and faking it (recording a file name, say) would put a claim in the evidence
that the bytes do not support.

**Signing your own document, without a second party (2026-10-12).** Every
delivery choice in the send flow ends in someone else's inbox, so a document that
needs exactly one signature — the sender's own — had no path through the product
short of adding a real address that then had to be waited on. `POST /signatures/self-sign`
creates the request with the caller as its only signer and returns the signing
link; the document page's **Sign yourself** button opens it. It is built on the
in-person handover, because that is the other place a link is handed over rather
than mailed (`sendInvites: false`), with two deliberate departures. The signer row
carries the caller's `userId`, so the session reads as an OIDC identity rather
than an anonymous guest — an account holder's signature should not be evidenced
the way a stranger's is. And no `HANDED_OVER` event is written: putting a device
in someone else's hands is a different fact from signing your own document, and a
trail that recorded one as the other would be wrong about who was present. The
signature itself still goes through the ordinary public room, so IP, timestamp,
user agent and content hash are captured exactly as for any other signer, and the
request is an ordinary request afterwards — cancellable, exportable, and visible
in the dashboard.

**And it collects fields, not just a signature.** The first cut of this flow
created a bare request: `self-sign` took a document id and nothing else, and the
placements a signer fills were read from `Document.templateId` — a link that is
only ever set **at upload**. A document uploaded without a template (the common
case for "I just need to sign this myself") therefore opened a signing room with a
blank page and no field on it, which is the one thing #81 spent a week removing
for everybody else. The fix is the picker, not a default: **Sign yourself** asks
which template's fields this session collects, preselecting the document's own
link, and `POST /signatures/self-sign` now takes an optional `templateId`.
`CreateRequestInput` carries it through to the same `loadTemplatePlacements` /
`placementsForRequest` path #81 built, so the placements are copied onto the
request and bound to the caller's own signer row — the room shows them, the values
land in the evidence, and the document is relinked to that template so a later
send from it collects the same fields. Two behaviors fall out of reusing that
path, both deliberate: a template is checked against the caller's tenant before
anything is created (a foreign id is a 404, not a silent no-fields request), and
a placement assigned to a second signer **refuses the self-sign** rather than
dropping it, because a one-signer request cannot honestly collect signer two's
field. Choosing no template stays legitimate — its panel says so, in amber, before
the room opens.

### W3 — Storage onto Onyx (P2, the one hard blocker)

Onyx v0.1's object store authenticated with HTTP Basic only, which no S3 SDK
speaks — so Signara's MinIO client could not talk to it, and presigned URLs,
which is how a browser fetches a document without the API proxying every byte,
were impossible. Both tracks of this workstream are now landed:

- **Track A (unblock) — done.** `4-social/onyx/services/objectstore/sigv4.go`
  implements AWS Signature Version 4 from the specification: the
  `AWS4-HMAC-SHA256` header form every SDK produces, and the presigned-URL form
  in the query string. It verifies the canonical request, the payload hash
  (`x-amz-content-sha256`, restoring the body for the handler afterwards),
  enforces a 15-minute clock skew and the `X-Amz-Expires` window, and refuses a
  request whose declared `SignedHeaders` are not all present. HTTP Basic is
  kept, so an existing deployment survives the upgrade — but a request that
  _claims_ SigV4 never falls back to it, which `sigv4_test.go` asserts. The
  signing-key derivation is pinned to the worked example published by AWS, so a
  failure names the primitive rather than the request.
  Landed upstream in Onyx, so this unblocks every S3-shaped consumer in the
  estate, not just Signara.
- **Track B (de-risked) — done.** The driver is a supported `S3_*` profile
  (endpoint, public endpoint, keys, bucket, path-style, region), and
  `storage.contract.spec.ts` is the contract test: upload → stat (incl. the
  checksum metadata) → presign → _fetch the presigned URL_ → read back → delete,
  run through minio-js so it exercises the real client rather than a stub. It is
  `S3_CONTRACT=1`-gated, so `npm test` stays hermetic.

Two gaps Track A exposed in Onyx, both fixed in the same pass: the endpoint
answered `Method Not Allowed` for `HEAD` bucket/object (every SDK probes a bucket
before writing), and it dropped `x-amz-meta-*` headers, so a client could not
check a download against the hash it uploaded.

**Exit — met 2026-09-15.** Both the contract and the deployment half are done and
verified end to end:

- The store was rebuilt from this tree and redeployed, so SigV4 exists in the
  _running_ container. Proven with the repo's own forward probe —
  `scripts/onyx-s3-test.mjs`, written when SDK support was still a prediction and
  now passing — and with `storage.contract.spec.ts` against the deployed endpoint
  and its real credentials, 6/6, presigned fetch included.
- `scripts/migrate-object-store.mjs` copied **and verified** all 12 objects
  (259,679 bytes): each was read back out of the target and compared on size and
  SHA-256, and every hash matched the `checksumSha256` the database already held.
- The API reads the `SIGNARA_S3_*` profile (a config change, not a code change —
  §5, and “Storage profile” in `docs/Deployment.md` for the rollback), MinIO is reduced to the
  `legacy-storage` profile and stopped, and its own credentials were deliberately
  left untouched so it can be restarted for a rollback.
- Verified through the **browser** path rather than only the API: a presigned URL
  signed for `storage.signara.innotel.us`, fetched through the edge, returned
  bytes whose SHA-256 equals the recorded checksum — with MinIO stopped. The same
  URL replayed against a different host is refused (`SignatureDoesNotMatch`).

**Track A had a third gap, and only running it live found it.** The bucket listing
read a bucket's top level and skipped directories, so every key containing `/` was
invisible — and every key Signara writes is `<org>/documents/<uuid>.pdf`. The
running store listed **1** object while holding **16**. Anything built on a
listing — a backup, an inventory, an age-out sweep — would have omitted every
document _without an error_. The listing is now recursive and honors
`prefix`/`delimiter`, with `http_list_test.go` pinning it and the REST smoke test
covering it end to end.

Two stale artifacts were corrected in the same pass: `onyx-objectstore-smoke.sh`
claimed SDKs could not talk to the store, and its own object calls omitted the
bucket from the URL, so it could never have passed; and `onyx-s3-test.mjs` was
still labeled a probe that was expected to fail.

**A fourth gap, found a week later by the backup mirror.** The store answered
`200` to a `HEAD` for a key that names a prefix — a prefix is a directory on
disk and the handler `stat`ed it without requiring a regular file — and `500` to
the `GET` that followed it, because reading a directory is `EISDIR`. Real S3
answers `404`. Not cosmetic: rclone probes with HEAD to decide
file-versus-directory, so it took `bucket/postgres` for a single object, listed
nothing beneath it and refused `--min-age` on it, and the backup mirror pruned
nothing for weeks while every run logged success (`docs/DisasterRecovery.md` §2).
HEAD and GET now answer `404` for such a key and both reads share one
`statObjectFile`, pinned by `http_object_prefix_test.go`; both deployed stores —
the storage plane and the mirror — were rebuilt from the fix and probed live.
The wider exposure was every client that stats an object before downloading it.

### W4 — Legacy history (P3, re-scoped)

See §6. The ETL described in `CONVERGENCE.md` v1 (Mongo → Postgres, files →
Onyx `legacy/sign-platform/`) is **only worth writing if the source exists**.

**Exit:** either the ETL runs and counts reconcile and a pilot tenant reads its
own history inside Signara, **or** a recorded decision says the history is
written off, with the recovery attempt and its result documented.

**Met 2026-09-15 — written off.** The recovery attempt is recorded below, with
the sources checked and what each returned. No ETL will be written; see §6 for
what is owed to users in place of the history.

### W5 — Edge, delivery and certificates (P4 — mostly done)

- [x] `sign.innotel.us` serves Signara; `CORS_ORIGINS` includes it.
- [x] **The alias set is measured, and provisioning now agrees with it — 2026-09-20.**
      Read live (the Technitium zone and the NPM hosts), the zone serves exactly
      **eight** names: `signara.innotel.us` (root), and `app`, `api`, `auth`,
      `admin`, `storage`, `subscribe` under `*.signara.innotel.us`, plus
      `sign.innotel.us` on the parent wildcard. All eight are one WAN IP and one
      certificate pair. `admin` is NPM's own administration UI behind Cerulean's
      SSO gate (`127.0.0.1:4180`), not a Signara app; `subscribe` is served in
      this zone but owned by `ips` (its subscribe service on `:3040`) and belongs
      under its own label if the estate ever trims public names. Both are kept,
      and both are now written down in `docs/Deployment.md` §2.
      **The dangerous finding was not the name set but the provisioning input.**
      `infra/cerulean/hosts.conf` had drifted from the deployment, so
      `make cerulean-provision` — and `CERULEAN_AUTO_PROVISION=true`, which the
      live `.env` sets and `setup.sh` honors — would have rewritten the edge to
      `api :8000` (the voice plane, `dograh-api`), `auth :9100` (nothing
      listening), `storage :9002` (the retired MinIO) and `admin :81` (**the raw
      NPM admin UI, with the gate removed**). A config typo that takes the edge
      down, not a documentation slip. All four corrected: the map now matches the
      live edge port-for-port, and the admin door's loopback upstream is
      expressible (`HostEntry.host` in `provision.py`) instead of being
      unrepresentable.
- [x] **Certificates verified live — 2026-09-20.** The `*.signara.innotel.us` and
      `*.innotel.us` wildcards are valid to 2026-12-14 and cover every name above;
      each name is served with the expected SAN. The ACME path is DNS-01 through
      Cerulean/Technitium (`_acme-challenge` records) — that is what issued them,
      and it is still the path renewal takes (`CERULEAN_RENEW_DAYS=30`).
- [x] **Mail: the signing domain is authenticated — 2026-10-03.** The estate runs
      its own mail server (Stalwart on `192.168.1.15`, serving `innotel.us`), and
      Alertmanager delivers through it (W6). `signara.innotel.us` is now a Stalwart
      domain with its own DKIM keys, and its SPF, DKIM (ed25519 + rsa) and DMARC
      records are published in the public zone — verified live, read back from
      `ns1.innotel.us`. The parent domain's own DKIM keys were published too, so
      mail actually sent as `@innotel.us` (the receiver's `alertmanager@innotel.us`,
      a served mailbox) verifies. Two caveats are recorded in the estate ops page
      (`innotel-platform-stack` `docs/container-placement.md`): the zone refuses
      Stalwart's TSIG dynamic updates, so these records were published by hand and
      the keys activated manually — a rotation needs the same hand; and Stalwart
      still refuses to _relay_ unauthenticated mail, so customer-facing mail needs
      an authenticated submission account before it leaves the estate.
- [x] Re-point anything still describing "sign-platform" in docs/comments — **done
      2026-09-19**: an estate-wide audit found no live references outside the
      retirement record itself, and the `sign` repo's forward-looking claims (README,
      `docs/stack.md`, the landing page) now say retired rather than "converging".
      Findings in `1-primary/sign/ARCHIVE.md` §7.

**Exit:** one documented public name set, valid certs, mail authenticated, no
stale references. **Met 2026-10-03.** The name set is measured and preserved by
provisioning, the certs are valid and announced, the references are gone, and the
signing domain's mail is authenticated — SPF/DKIM/DMARC for `signara.innotel.us`
and DKIM for the parent, published and read back live. The remaining clause is
operational, not architectural: outbound relay needs an authenticated submission
account, and the records were published by hand because the zone refuses
Stalwart's TSIG updates. Two
names remain outside this map by construction — the zone root `signara.innotel.us`
and `sign.innotel.us` serve traffic but are not subdomains of `CERULEAN_BASE_DOMAIN`,
so `provision.py` cannot express them; they are managed by Cerulean directly.

### W6 — Operations (P5)

- [x] **Backups that exist off the box — 2026-09-20.** The mirror now lives on
      another machine: `BACKUP_S3_*` points at a dedicated `onyx-objectstore` on
      `192.168.1.60:2091` (host `onyx`; renumbered from `.10`, so the store was
      rebuilt there 2026-10-12 — see DisasterRecovery.md §2),
      `BACKUP_REQUIRE_REMOTE=true`, the identity
      database included, and `signara_backup_mirror_offhost` reads **1** — checked in
      Prometheus, not inferred — so `BackupIsLocalOnly` clears. Verified by reading
      the objects back off `.10`'s disk. Two deliberate choices, both learned from
      near-misses here: the store is **dedicated**, not `.10`'s existing e2e
      object store (that one keeps objects in a docker named volume with the
      checked-in `onyx-e2e-access` credentials, so a `down -v` would delete the
      backups and anyone could read them); and its storage is a **dedicated host
      disk mount** (`/srv/signara-backup-store/data`, outside `/mnt/onyx`), started
      from `compose.signara-backup.yml` by `/opt/onyx/setup.sh`, so neither a dev
      teardown nor an ONYX rebuild can take it with it.
      What remains is _off-site_, not off-host — a LAN peer is not a copy that
      survives the site — and `.10` is a development box rather than a provisioned
      backup target. **There is no off-site target to point at yet (2026-09-21)**:
      the estate has none, so this is waiting on hardware rather than unexamined,
      and `BACKUP_S3_*` is a config change the moment one exists. This item is met;
      that is the next durability step. The
      mirror's **retention had been pruning nothing** since 2026-09-20 02:15 while
      every run reported success; the cause was in `onyx-objectstore`, not the
      backup script, and it is fixed there (W3's fourth gap), with both stores
      rebuilt. The `rclone lsf` form that used to return nothing now lists the
      dumps.
- [x] **A restore drill, performed and recorded** — `scripts/restore-drill.sh`
      (2026-09-20): seed mode, dump mode, refusal of a non-Signara dump, and then a
      **production dump fetched back out of the ONYX mirror and restored on the
      deployment host** (3 organizations, 3 users, 12 documents, 105 audit rows).
      Recorded with its limits in `docs/DisasterRecovery.md` §4.
- [x] **The drill runs on a schedule** — `.github/workflows/restore-drill.yml`
      (2026-09-20) runs seed mode monthly and keeps the log as an artifact, so the
      restore path is exercised between operator drills rather than only when someone
      remembers to run it.
- [x] Monitoring on the api/web/queue — **closed 2026-10-02: Prometheus and
      Alertmanager run on the host and now deliver.** All three scrape targets are
      up (`signara-api`, `signara-backup`, `prometheus`) and the rules evaluate: the
      only alert firing is `BackupIsLocalOnly`, which is the correct reading, not a
      false positive. Starting it exposed two defects, both fixed: the MinIO scrape
      job could only ever be down (the store is retired and profile-gated), so
      `StorageEndpointDown` was a permanent false critical; and `alertmanager.yml`
      used `${SMTP_PASSWORD}` against `smtp.example.com`, which Alertmanager cannot
      expand — `amtool check-config` reported SUCCESS on it while the receiver sent
      nowhere. The config is now rendered from `.env` at container start.
      **Closed 2026-10-02 — the in-house mail server became the destination.** The
      estate stood up its own Stalwart on `192.168.1.15` (the same server the other
      stacks relay through), so `.env` now has `SMTP_HOST=192.168.1.15`,
      `SMTP_PORT=25` and `ALERT_EMAIL_TO=admin@innotel.us`. Waking it surfaced two
      defects the roadmap had not named, each a connection that succeeds and
      delivers nothing. First, Alertmanager speaks `EHLO` with the container
      hostname, which Go defaults to `localhost`, and Stalwart refuses a single-label
      name (`550 5.5.0 Invalid EHLO domain`); fixed by a new `SMTP_HELLO` setting
      (rendered by the entrypoint, default `signara.innotel.us`) on the receiver's
      `hello:`. Second, Stalwart offers `STARTTLS` with a **self-signed** certificate
      that names no address (`rcgen self signed cert`, SAN `localhost`), so
      Alertmanager refuses to send (`x509: cannot validate certificate for
192.168.1.15`); fixed by a new `SMTP_TLS_INSECURE` setting (default false) on
      the receiver's `tls_config.insecure_skip_verify`, which keeps `STARTTLS` and
      skips verification only where the operator asks. Verified by injecting alerts
      through the v2 API and reading the dispatched notification in the container
      log.
- [x] **An upgrade path written down** — `docs/Deployment.md` §6 (2026-09-20).
      Its original reading was **wrong and has been corrected**: the deployment did
      run registry images (both containers carried `RepoDigests` into images CI
      built on 2026-09-07), not a host build — the earlier check inspected image
      names that did not exist on the host and concluded "no `RepoDigests`" from
      that. The real defect was in CI: `docker-build.yml` passed no
      `NEXT_PUBLIC_*` build args, so the published web image inlined the
      Dockerfile's `localhost` defaults and every deployment of it was broken in
      the browser. Fixed, with smoke-test coverage; the host now runs a host build
      of current `main` instead. §6.1 and §6.2 are the two routes (host build, or
      pin `sha-<commit>` and pull); §6.3–§6.5 cover forward-only migrations,
      verification, and rollback.
- [x] **The localhost sign-in defect, again — but the real cause was CI's
      tags — closed 2026-10-03.** The deployed app sent sign-in to
      `http://localhost:8000/api/v1/auth/login` while the API itself already
      redirected correctly to Cerulean's shared Authentik. Two defects stacked:
      first, the web Dockerfile still defaulted `NEXT_PUBLIC_*` to localhost, so
      any build that did not pass the args inlined it (the 2026-09-20 fix
      guarded CI, not the Dockerfile); second — and this is why the earlier fix
      never reached production — `docker-build.yml` published only `:main` and
      `:sha-<commit>`, never `:latest`, while the compose files default to
      `ghcr.io/innotelinc/signara-web:latest`. The corrected image existed and
      was simply never pulled. Fixed in the image build: both public URLs are
      now **required**, a loopback value is **refused** unless a build opts in
      (`NEXT_PUBLIC_ALLOW_LOOPBACK=true`, only the dev compose file), and a
      post-build scan fails the image if the emitted bundle still names a
      loopback origin. Fixed in CI: `latest` is published from the default
      branch, and the Grype/Trivy container scan (which the new required args
      had broken) now passes non-loopback placeholders. The smoke test's
      positive assertion was also dead — it required a closing quote after
      `login`, which the real `?next=` href never has — so it now fails, not
      warns, when the sign-in link does not point at the API. The host runs
      pinned artifacts (`SIGNARA_WEB_IMAGE=…:sha-5515d6e`, `SIGNARA_API_IMAGE=…:sha-a4c8282`),
      per §6.2.

**Exit:** the restore drill is a dated entry in the DR doc, not a plan — **met,
including against a production dump on the deployment host** — and the mirror is
now on another host (`signara_backup_mirror_offhost` 1). What remains is
durability and delivery beyond that: an **off-site** copy, since a LAN peer
does not survive the site, and monitoring delivery — the stack runs, but nothing
can be sent anywhere until a relay exists (see the monitoring item above). The
upgrade path is written (`docs/Deployment.md` §6). The RTO of ≤ 4 h now covers
losing this host; it is still an estimate for anything that takes the whole LAN.

## 4. Phase plan

| Phase                  | Scope                                                              | Status                                                                                                                                                                                                                                                                                                                                               | Exit criteria                                                                       |
| ---------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| **P0 — Freeze legacy** | sign-platform stable fallback + backups                            | **Moot** — the host is gone; nothing to freeze                                                                                                                                                                                                                                                                                                       | replaced by §6 recovery attempt                                                     |
| **P1 — Parity**        | W1 + W2                                                            | **In progress**                                                                                                                                                                                                                                                                                                                                      | every parity row shipped/decided/scheduled; verify script green                     |
| **P2 — Onyx**          | W3                                                                 | **Done 2026-09-15** — SigV4 shipped and deployed, 12 objects migrated and verified, MinIO demoted                                                                                                                                                                                                                                                    | a presigned fetch through the edge returns the recorded checksum with MinIO stopped |
| **P3 — Migration**     | W4                                                                 | **Conditional on §6**                                                                                                                                                                                                                                                                                                                                | counts reconcile _or_ a recorded write-off                                          |
| **P4 — Cutover**       | W5                                                                 | **Done** (2026-09-15)                                                                                                                                                                                                                                                                                                                                | signers sign on Signara at `sign.innotel.us`                                        |
| **P5 — Retire legacy** | archive the `sign` repo, drop dead DNS/proxy hosts, final doc pass | **Done 2026-09-20** — locales harvested, the parity reference written (`docs/OpenSignParity.md`), duplicated tooling re-verified at the frozen tip, publishing workflows gated, **`innotelinc/sign` archived read-only** (tag `sign-platform-final`), the stale `api.sign.innotel.us` record removed, and **both OpenSign images deleted from GHCR** | nothing in the estate refers to OpenSign except history                             |

## 5. Next actions (ordered)

1. ~~Timebox the legacy-data recovery (§6)~~ — **done 2026-09-15: written off.**
   The sources checked and their results are in §6; P3's ETL is canceled rather
   than pending.
2. ~~Write `signara/scripts/verify-sso.py`~~ — **done 2026-09-15**; it passes
   against the live deployment, which closes the last untested zone.
3. ~~File the W2 parity checklist as issues~~ — **done 2026-09-15**: issues
   #81–#92. The four decisions (bulk send, in-person signing, cloud-storage
   import, SMS/WhatsApp) are now `question` issues that need an owner's answer,
   not a default.
4. ~~Open the Onyx SigV4 work item and land it~~ — **done 2026-09-15**
   (`services/objectstore/sigv4.go`, `storage.contract.spec.ts` 6/6, and
   `sigv4_vectors_test.go` replaying AWS's published vector suite against it).
5. ~~**Run one restore drill**~~ — **done 2026-09-20**, including a production
   dump read back out of the mirror (`docs/DisasterRecovery.md` §4). ~~Make the
   mirror a different host~~ — **done 2026-09-20**: `BACKUP_S3_*` points at a
   dedicated store on `192.168.1.60` and `signara_backup_mirror_offhost` reads 1
   (see W6). **Still open: an _off-site_ target**, and there is none in the estate
   yet — so this waits on hardware rather than on an unexamined gap. Until one
   exists the mirror is a LAN peer and losing the site still outlives the RTO.
6. ~~**Cut storage over to Onyx**~~ — **done 2026-09-15**: 12 objects migrated
   and verified against `checksumSha256`, `SIGNARA_S3_*` points at the store,
   MinIO demoted to `legacy-storage` and stopped. See W3.
7. **Archive `sign` on GitHub** (P5) — follow `1-primary/sign/ARCHIVE.md`: tag the
   frozen commit, archive the repository read-only, and stop its
   image-publishing workflow (gated to manual dispatch on 2026-09-20; the two
   GHCR packages it published are an operator decision, ARCHIVE.md §6). The
   assets worth keeping are already out: the seven locale catalogs ship in
   `apps/web/public/locales/` and the vocabulary/mail/certificate reference the
   parity rows need is [docs/OpenSignParity.md](OpenSignParity.md).

## 6. The legacy data question (do this first)

What is known:

- `192.168.1.11` answers nothing on ICMP, `:3000`, `:8080` or `:27017`.
- No `sign-platform*` container or volume exists on this host, and nothing named
  `sign-platform` is on this filesystem.
- `/var/backups` here holds only OS-level artifacts (alternatives, apt state).
- The nightly backup script was `/usr/local/bin/sign-platform-backup.sh` **on
  `.11`** and was never committed, so its destination is unrecorded — and if it
  wrote to `.11`'s own disk, the archives died with the box.

Decision tree:

| Finding                                                                        | Then                                                                                                                                                                                  |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.11` boots, or its disk can be attached                                       | P3 as originally planned: dump + `opensign-files` volume → ETL → Onyx `legacy/` prefix                                                                                                |
| An archive exists elsewhere (another host, cloud bucket, an operator's laptop) | P3 with the ETL written against the archive; verification report against `DocumentHash`                                                                                               |
| Neither                                                                        | **Record the write-off.** Signara starts clean; offer a documented import path (an operator can still hand over a PDF) and make sure nobody promises "your old envelopes are in here" |

### The recovery attempt — performed 2026-09-15, found nothing

The timebox was one pass of looking, and it is spent. What was checked:

| Source                                                        | Result                                                                                                                                                                                                          |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `192.168.1.11`                                                | No ICMP; `:3000`, `:8080`, `:27017` closed; **`:22` closed too**, so it is not a reachable host in any state, only an address                                                                                   |
| `mongodump` archives / `opensign-files` tarballs on this host | None. A filesystem-wide search for `*.tar.gz                                                                                                                                                                    | *.tgz | *.bson | *.dump | *.archive` matching sign/opensign/mongo found nothing of ours |
| The backup script                                             | `sign-platform-backup.sh` appears in the `sign` repo **only inside the convergence documents** describing it, never as a committed file — so its destination was never recorded anywhere a reader could find it |
| A network share or NAS                                        | No NFS/CIFS/SMB mount on this host                                                                                                                                                                              |
| Retention                                                     | The documented retention was **14 days** from the first verified run on 2026-09-09, so even a surviving archive would have aged out around 2026-09-23                                                           |

**Decision: written off.** The P3 ETL is therefore not written — an ETL with no
source is a liability, not progress. If an operator turns up a copy later, this
table is the place to record it and P3 reopens.

What Signara owes users instead, so the write-off is not silent:

1. Say it in the launch note: **documents created on the previous platform are
   not in Signara.** No wording that implies otherwise.
2. Keep a documented way to bring a finished document in by hand, so an operator
   holding a PDF can still attach it to a record.

The reason this is a risk at all is that the last migration's durability depended
on an unversioned script on a single box. The remediation is §W6: a backup target
that is a different host, and a restore drill that has actually been run.

## 7. Risks

- **A second silent data loss.** Halved again, not closed. The restore path is
  rehearsed (`scripts/restore-drill.sh`, §W6), local-only backups are an alert
  rather than a log line, and the mirror is now **on another host** with a drill
  against a production dump read back out of it — so losing this host no longer
  loses the data. What remains is the part the relocation does not reach: the
  mirror is a **LAN peer**, and the estate has no off-site target to point it at
  (W6). Until there is one, losing the _site_ still outlives the RTO.
- ~~**Onyx's SigV4 milestone slips.**~~ Cleared: SigV4 landed and the contract
  test passes against it. The residual risk is the **data copy** — moving
  existing objects into Onyx and proving the count, which is a migration chore
  rather than a blocker.
- **Parity by assumption.** The checklist above is an inventory of API surface,
  not of user expectations. Rows marked "decide" need a decision from the owner,
  not a default.
- **Two billing systems.** Signara has a `billing` module; the estate's rule is
  Magnate owns revenue. Resolve deliberately or it will drift into a second
  source of truth.
- **Public-name sprawl.** Every alias is another gated, certified, monitored
  surface; the estate just spent a day closing exactly those.

## 8. Decisions needed

1. ~~**Legacy data:** timebox the recovery, or write it off now?~~ — **settled
   2026-09-15: written off** (§6), after the recovery pass found nothing.
2. **Parity rows marked "decide"** — bulk send, cloud-storage imports,
   SMS/WhatsApp, i18n: ship or explicitly out of scope? (In-person signing was
   answered on 2026-09-21 — shipped; see W2.)
3. **Billing:** Signara's module as a Magnate client, or removed?

### Recommendations for the owner (2026-10-07)

Each "decide" row needs an **owner's** answer, not a default. These are the
recommendations put to the tracker (issues #86/#89/#90/#92), with the reason, so
the decision is a yes/no rather than an open question:

- **Bulk send (#86) — recommend out of scope for v1.** The per-recipient flow
  already exists and no tenant has asked; a batch is a per-recipient fan-out
  _plus_ a batch view so a partial batch is legible, which is real work. Reopen
  on the first tenant that runs one document to many recipients repeatedly.
- **Cloud-storage import (#89) — recommend out of scope.** Storage is our own
  object store, so each provider is a _source_, and each source is an OAuth
  client, a token store and a data-egress question for a convenience that
  download-then-upload already covers.
- **SMS / WhatsApp (#90) — recommend email-only, stated.** Email is the
  supported channel; say so in the UserGuide rather than leaving it implicit,
  and treat a signer without email as a support path. A messaging provider
  adds cost and consent handling for a channel email already covers.
- **Billing (#92) — recommend Signara meters, Magnate bills.** Keep
  `billing`'s usage/plan read for enforcement, and make Magnate the revenue
  owner and the source of invoices/subscriptions; remove the second invoicing
  path rather than run two sources of truth for what a customer owes.
- **i18n (#91) — the premise is stale.** The seven locale catalogs shipped
  2026-09-20 (they exist and are wired); what remains is extracting the strings
  for screens newer than the harvested catalogs, as those screens are touched.
  Not a decision, a working note — see W2.
- **Templates (#81) — landed 2026-09-21.** The field-placement work is done
  (editor, hydration, evidence); the one deliberate exception is `ATTACHMENT`,
  which is refused at send with a reason rather than faked. Close the issue.

---

_Companion docs: `docs/Architecture.md`, `docs/Deployment.md`,
`docs/Security.md`, `docs/DisasterRecovery.md`,
`docs/OpenSignParity.md` (the harvested parity reference);
`1-primary/sign/CONVERGENCE.md` (v1 history and the data mapping tables);
`ips/docs/sign-in-posture.md` (the estate sign-in posture these workstreams plug
into)._

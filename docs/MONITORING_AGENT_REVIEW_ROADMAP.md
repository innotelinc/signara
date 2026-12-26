# Monitoring Agent Review Roadmap

A quarterly review of the estate's monitoring and alerting surface, authored by the Signara + infra teams, so the estate does not silently lose the ability to tell when something is broken. The estate already lost a platform's history to exactly this gap (see `docs/DisasterRecovery.md` §2, §4, the 2026-10-12 incident, and the tenant alert in `docs/DisasterRecovery.md`).

This doc is the **plan**; the drills and the runbook updates are the **proof**.

## Objectives

| Metric | Target | Notes |
|---|---|---|
| Coverage | Every alert the estate depends on has a runbook **and** a drill record in this doc | The 2026-10-12 incident reached nobody because the alerting came up while the failure was already 19 days old |
| Fidelity | At least one run per alert path verifies the *end-to-end* failure, not just the metric | Green metrics with a broken path are the silence the estate already suffered |
| Ownership | Every alert names a team and a runbook owner | Absent from `BackupJobFailed`'s runbook historically — it pointed at infra/backup logs and stopped |
| Freshness | Each runbook is exercised quarterly; stale runbooks are flagged | A runbook that is never run is a lie told by a working panel |
| Signal | No alert pages the people who cannot act on it | Estate domain, on-call rotation, and the proxy host / i4 / i3 reachability must all be reachable from the same place the alert fires |

## Principles

- **Alerts are code.** A runbook without a probe is a document nobody can trust; a probe without a runbook is a page nobody can answer.
- **A failure path that is untested is assumed broken.** The estate's own lesson (2026-10-12, 2026-09-20): when the store refused streaming SigV4 uploads, every `mc` PUT against it failed silently; the mirror kept reporting green and pruning nothing; it grew without bound for ~18 days and nobody was told. The fix was two-sided: the store behavior changed *and* the client shape was hardened; but the real change was that a runbook now exercises the path end-to-end (see `docs/DisasterRecovery.md` §4 drill table, 2026-09-20, 2026-10-12).
- **The person who is paged must be able to reach the thing that paged them.** The estate's alerts route through the onyx mirror (192.168.1.60:2091) for durability, so the mirror must be reachable from the paged operator and from the recovery host by the same path the failure would take. A mirror that is tested only from one host is not proved across the failure surface.

## The authoritative targetship for the onyx mirror

The backup traffic that feeds the `BackupJobFailed` / `BackupStale` alerts uses the **onyx-objectstore mirror** at `192.168.1.60:2091`, bucket `signara-backups`, signed with:

- `BACKUP_S3_ACCESS_KEY=signara-backup-e53ba9c3b9085304`
- `BACKUP_S3_SECRET_KEY=b5e1c9b008d7b09073223ff20619e111c2827d57c82c5d049ebf28a460c2d57c`
- `BACKUP_S3_ENDPOINT=http://192.168.1.60:2091`
- `BACKUP_S3_BUCKET=signara-backups`
- `BACKUP_LOCAL_ADDRESSES=192.168.1.44`
- `BACKUP_REQUIRE_REMOTE=true`

These are the **only** settings that matter for the backup alerts. The compose config (`docker-compose.prod.yml` + `docker-compose.override.prod.yml`) and the container env both carry them; `backup.sh` and `restore.sh` read `BACKUP_S3_ENDPOINT`/`BACKUP_S3_BUCKET`/`BACKUP_S3_ACCESS_KEY`/`BACKUP_S3_SECRET_KEY` from the environment (via the compose config env, which is the source of truth), and `backup.sh` writes to that mirror using `rclone` with `--s3-provider Other` + `--s3-force-path-style`. The metrics (`backup_metrics.py` + the container env) serve `signara_backup_*` from `/backup-cache/status.prom`.

The `AuthentikBackupMirrorIsLocalOnly` alert is tied to the **authentik mirror** (`cerulean_authentik_backup_*`), which lives on a different host and has its own `BACKUP_S3_*` pair — do not merge the two. That alert fires because the authentik dump is not proven to leave its host (Cerulean's mirror). It is an infra/host problem, not a Signara backup problem; treat it separately.

## Milestones

### M1 — BackupJobFailed wired to the onyx mirror and verified end-to-end (done)

- [x] `BACKUP_S3_ENDPOINT=http://192.168.1.60:2091` in the compose config + container env, carried into `backup.sh` env and `backup_metrics.py` read of `/backup-cache/status.prom`
- [x] `signara_backup_mirror_offhost=1`, `signara_backup_remote_enabled=1`, `signara_backup_last_status=1`, `signara_backup_last_success_timestamp` recent
- [x] `BackupJobFailed` (`signara_backup_last_status == 0`, 30m for) **cleared** — current alerts show only `AuthentikBackupMirrorIsLocalOnly` among backup-family alerts
- [x] Manual restore drill executed and restored a production dump from the mirror: `docker compose exec --env CONFIRM_RESTORE=true backup /backup/restore.sh /backup-cache/db-20260920T021617Z.dump` → restore succeeded (`Signara database restored from …`)
- [x] Runbook entry in `docs/DisasterRecovery.md` §7 "Backup failure (alert BackupJobFailed / BackupStale)" points at `192.168.1.60:2091`, `signara-backups`, the on-prem credentials, and the `restore.sh` playbook
- [x] `AuthentikBackupMirrorIsLocalOnly` is acknowledged as a separate infra/host issue for the Cerulean authentik mirror, not folded into the Signara backup work

### M2 — Quarterly drill: restore the latest production dump from the onyx mirror to a throwaway DB, verify row counts + checksums

- [ ] Script a throwaway Postgres container + `restore.sh` against the **latest** production dump pulled from `signara-backups/postgres/` on `192.168.1.60:2091` with the on-prem creds, verify `_prisma_migrations` intact + document count + signing-request foreign-key integrity + a sample document checksum
- [ ] Record the drill in `docs/DisasterRecovery.md` §4 table with date + result + hashes
- [ ] Confirm the mirror's prune still works (no `can't limit to single files when using filters` in the log) by grepping the last 3 runs of `backup.log` for that string — zero occurrences expected; if present, the mirror is growing without bound and the path is broken even if the metric is green

### M3 — Verify the on-prem credential rotation path still works (key rotation + mirror re-auth)

- [ ] Exercise rotating `BACKUP_S3_ACCESS_KEY`/`BACKUP_S3_SECRET_KEY` on the onyx mirror store, re-authorize the backup container with the new pair via the compose config env, re-run the backup + restore drill, confirm zero `AccessDenied` in the log
- [ ] Confirm the rotation is reflected in the compose config env and the container env, and that a stale credential in the container (e.g. an old `BACKUP_S3_SECRET_KEY` not updated in the compose config) is caught by the restore drill failing with `AccessDenied`
- [ ] Confirm the rotation does not break the **source** `SOURCE_S3_*` (the live store at `http://192.168.1.60:2090`, `signara-documents`, `signara-8aeedb3abba7` / `db67f481a419cb5115939184935a6b7650082f3d768f7686`) — they are different keys on the same host; rotating one must not disturb the other

### M4 — Verify the alert route itself is intact (the path from failure → page)

- [ ] Confirm `BackupJobFailed` fires and clears in Alertmanager when a backup run fails then succeeds — exercise by setting `BACKUP_S3_ENDPOINT` to a dead value in the compose config, re-run backup, confirm `BackupJobFailed` appears in AM, then restore the correct endpoint and confirm it clears
- [ ] Confirm the on-prem creds are only reachable by the route the failure would take (the onyx mirror's LAN) — i.e. the mirror is reachable from the host that runs the backup and from the recovery host by the same path
- [ ] Confirm `BackupStale` fires when no success in 36h — exercise by setting `BACKUP_S3_ENDPOINT` to a dead value and waiting 36h (or, cheaper, set `BACKUP_REQUIRE_REMOTE=true` + dead endpoint, run backup, confirm `BackupJobFailed` + `BackupStale`); restore + confirm clear

### M5 — Runbook owners + freshness

- [ ] Every backup-related alert (`BackupJobFailed`, `BackupStale`) has an owner in this doc + a quarterly runbook exercise; `AuthentikBackupMirrorIsLocalOnly` is owned by the Cerulean infra team (on 192.168.1.71), not this doc.
- [ ] Stale runbooks flagged if not exercised within 90 days
- [ ] The `AuthentikBackupMirrorIsLocalOnly` alert has a runbook entry in Cerulean's docs (it is Cerulean's mirror, not Signara's) — coordinate with the infra team

## Open items

- `AuthentikBackupMirrorIsLocalOnly` is active (Cerulean authentik mirror not proven off-host on 192.168.1.71) — Cerulean infra team owns it. Recommended on-prem target: the same onyx mirror, `BACKUP_S3_ENDPOINT=http://192.168.1.60:2091`, `BACKUP_S3_BUCKET=cerulean-authentik-backups`, a dedicated authentik-mirror credential, `BACKUP_LOCAL_ADDRESSES=192.168.1.71`, `BACKUP_REQUIRE_REMOTE=true`. The authentik dump runs on Cerulean (`1-primary/cerulean/scripts/authentik-db-backup.sh`).
- The mirror is on the same LAN (192.168.1.60), so it does not survive the site going away; an off-site mirror is a later durability step, not a restatement of this one
- The mirror's state lives on a dedicated host disk mount (`/srv/signara-backup-store/data`, outside `/mnt/onyx`), so rebuilding ONYX keeps it, but the box is not provisioned as a backup target; treat it as durable-but-single-site

## References

- `docs/DisasterRecovery.md` — the canonical runbook, drill table, and on-prem endpoint + creds
- `infra/backup/backup.sh` + `restore.sh` — the backup + restore paths
- `infra/backup/backup_metrics.py` — the metrics side
- `infra/monitoring/prometheus/rules.yml` — `BackupJobFailed`, `BackupStale` rules
- `docker-compose.prod.yml` + `docker-compose.override.prod.yml` — the env source of truth

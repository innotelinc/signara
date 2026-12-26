#!/usr/bin/env bash
set -Eeuo pipefail

TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_DIR="${BACKUP_DIR:-/backup-cache}"
OBJECT_BACKUP_DIR="$BACKUP_DIR/minio/$TIMESTAMP"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-30}"
STATUS_FILE="$BACKUP_DIR/status.prom"

# Whether this run wrote a copy somewhere other than the box it backs up. It is
# reported as a metric and alerted on, because "backups ran" and "backups would
# survive losing this host" are different facts and only the first one had a
# signal: the estate lost a platform's whole history to exactly that gap (see
# 1-primary/sign/ARCHIVE.md §8). BACKUP_S3_* unset is a legitimate state — it is
# not allowed to be a *quiet* one.
REMOTE_CONFIGURED=false
REMOTE_OK=false

# A mirror is only off-host if it is not this host — a store on the same box
# gives no durability and must not be allowed to read as if it did. The job runs
# in a container and cannot see the host's LAN addresses, so the operator
# declares them in BACKUP_LOCAL_ADDRESSES; the endpoint is resolved and compared
# against them. No declaration means nothing is claimed: off-host is a fact to
# prove, and the alert stays up until it is proven.
MIRROR_OFFHOST=0

# Authentik is the identity plane: a restore without it brings the documents back
# but not the accounts that reach them. On some deployments it runs in this stack;
# on others it belongs to another one (in this estate, to Cerulean), so the dump is
# taken only when a target is configured — and reported either way, because an
# identity backup that is silently absent is a gap found during a restore.
IDENTITY_COVERED=0

# Whether identity is *expected* to be in this backup. It is when a target is
# configured; it is not when the identity plane lives on another host this stack
# cannot reach (a docker network does not span hosts), where the host that owns
# it dumps it instead (1-primary/cerulean/scripts/authentik-db-backup.sh). The
# distinction is what keeps IdentityDatabaseNotBackedUp honest: it must fire when
# a configured dump goes missing, and stay quiet when identity is out of scope —
# not the other way round.
#
# It is decided from the configuration here, before any dump is attempted, and
# published on failure as well as success. Deciding it at the dump published the
# flag only when the run got that far: a failure in an earlier step carried
# whatever the last *successful* run left behind, and once that predates the
# metric the key drops out of status.prom entirely — a series that is absent
# cannot fire a rule, so "configured to cover identity, not covering it" went
# quiet exactly when it began (2026-09-23, whose status file still held it).
IDENTITY_EXPECTED=0
if [[ -n "${AUTHENTIK_POSTGRES_PASSWORD:-}" ]]; then
  IDENTITY_EXPECTED=1
fi

log() { echo "[backup] $*"; }

endpoint_host() { # strip scheme, credentials, port and path off an S3 endpoint
  printf '%s' "$1" | sed -E 's#^[a-zA-Z][a-zA-Z0-9+.-]*://##; s#\?.*$##; s#/.*$##; s#^.*@##; s#:[0-9]+$##'
}

resolve_ipv4() { # best-effort; prints nothing when the name cannot be resolved
  local host="$1"
  case "$host" in
    '' ) return 0 ;;
    *[!0-9.]* ) ;;                      # a name, needs a lookup
    * ) printf '%s\n' "$host"; return 0 ;;  # already a literal address
  esac
  if command -v getent >/dev/null 2>&1; then
    getent hosts "$host" 2>/dev/null | awk '{ print $1 }' | grep -E '^[0-9.]+$' && return 0
  fi
  nslookup "$host" 2>/dev/null | awk -F': *' '/^Address/ { print $2 }' | grep -E '^[0-9.]+$'
  return 0
}

carried_over() { # $1 = metric name, from the previous status file
  awk -v k="$1" '$1 == k { print $2 }' "$STATUS_FILE" 2>/dev/null || true
}

finish() {
  local code=$?
  if (( code == 0 )); then
    {
      echo "signara_backup_last_status 1"
      echo "signara_backup_last_success_timestamp $(date +%s)"
      if [[ "$REMOTE_CONFIGURED" == true ]]; then
        echo "signara_backup_remote_enabled 1"
        if [[ "$REMOTE_OK" == true ]]; then
          echo "signara_backup_remote_last_success_timestamp $(date +%s)"
        else
          carried="$(carried_over signara_backup_remote_last_success_timestamp)"
          [[ -n "$carried" ]] && echo "signara_backup_remote_last_success_timestamp $carried"
        fi
      else
        echo "signara_backup_remote_enabled 0"
      fi
      echo "signara_backup_mirror_offhost $MIRROR_OFFHOST"
      echo "signara_backup_identity_expected $IDENTITY_EXPECTED"
      echo "signara_backup_identity_covered $IDENTITY_COVERED"
    } > "$STATUS_FILE"
    log "backup completed successfully"
  else
    last_success="$(carried_over signara_backup_last_success_timestamp)"
    remote_enabled="$(carried_over signara_backup_remote_enabled)"
    remote_success="$(carried_over signara_backup_remote_last_success_timestamp)"
    remote_offhost="$(carried_over signara_backup_mirror_offhost)"
    identity_covered="$(carried_over signara_backup_identity_covered)"
    {
      echo "signara_backup_last_status 0"
      [[ -n "$last_success" ]] && echo "signara_backup_last_success_timestamp $last_success"
      [[ -n "$remote_enabled" ]] && echo "signara_backup_remote_enabled $remote_enabled"
      [[ -n "$remote_success" ]] && echo "signara_backup_remote_last_success_timestamp $remote_success"
      [[ -n "$remote_offhost" ]] && echo "signara_backup_mirror_offhost $remote_offhost"
      # Configuration, not the last good run: this run's IDENTITY_EXPECTED is a
      # fact about the deployment even when the run itself failed, so it is
      # published from here rather than carried over.
      echo "signara_backup_identity_expected $IDENTITY_EXPECTED"
      [[ -n "$identity_covered" ]] && echo "signara_backup_identity_covered $identity_covered"
    } > "$STATUS_FILE"
    log "backup failed (exit $code)" >&2
  fi
  exit "$code"
}
trap finish EXIT

mkdir -p "$BACKUP_DIR" "$OBJECT_BACKUP_DIR"

backup_database() {
  local name="$1" host="$2" user="$3" password="$4" database="$5"
  local output="$BACKUP_DIR/${name}-${TIMESTAMP}.dump"
  log "Dumping $name PostgreSQL database..."
  # A database that is still replaying its WAL answers "the database system is
  # starting up", and one that has just restarted answers "connection refused".
  # `depends_on: service_healthy` is evaluated once, when this container starts,
  # so neither is excluded by it — and the run that loses the race records a
  # failure that stays on the dashboard until the next daily attempt. Retry for a
  # bounded minute: a backup that is a minute late is fine, a backup that is a
  # day late is the alert.
  local attempt
  for attempt in $(seq 1 30); do
    if PGPASSWORD="$password" pg_dump \
      -h "$host" -U "$user" -d "$database" \
      -Fc --no-owner --file "$output"; then
      return 0
    fi
    rm -f "$output"
    if (( attempt == 30 )); then
      log "Dumping $name failed after $attempt attempts"
      return 1
    fi
    log "Dumping $name failed (attempt $attempt/30); retrying in 2s..."
    sleep 2
  done
}

backup_database "db" "${POSTGRES_HOST:-postgres}" "${POSTGRES_USER:-signara}" \
  "${POSTGRES_PASSWORD:?POSTGRES_PASSWORD is required}" "${POSTGRES_DB:-signara}"

if [[ "$IDENTITY_EXPECTED" == 1 ]]; then
  backup_database "authentik-db" "${AUTHENTIK_POSTGRES_HOST:-authentik-db}" \
    "${AUTHENTIK_POSTGRES_USER:-authentik}" "$AUTHENTIK_POSTGRES_PASSWORD" \
    "${AUTHENTIK_POSTGRES_DB:-authentik}"
  IDENTITY_COVERED=1
else
  log "WARNING: AUTHENTIK_POSTGRES_PASSWORD is unset — the identity database is"
  log "WARNING: not in this backup, so a restore would bring back the documents"
  log "WARNING: without the accounts that reach them (docs/DisasterRecovery.md §2)."
  log "WARNING: if the identity plane lives on another host, that host must dump"
  log "WARNING: it (1-primary/cerulean/scripts/authentik-db-backup.sh); this run"
  log "WARNING: reports signara_backup_identity_expected 0 so it is not mistaken"
  log "WARNING: for a coverage gap here."
fi

: "${SOURCE_S3_ENDPOINT:?SOURCE_S3_ENDPOINT is required for object backup}"
: "${SOURCE_S3_ACCESS_KEY:?SOURCE_S3_ACCESS_KEY is required for object backup}"
: "${SOURCE_S3_SECRET_KEY:?SOURCE_S3_SECRET_KEY is required for object backup}"
: "${SOURCE_S3_BUCKET:?SOURCE_S3_BUCKET is required for object backup}"

# rclone, not mc, for every object transfer — reads included. The estate's object
# store refuses streaming SigV4 uploads (services/objectstore/sigv4.go answers 501
# for a STREAMING-* payload hash) and mc streams every PUT, so `mc cp` against it
# fails with "streaming SigV4 payloads are not supported" whatever flags it is
# given — verified against the running store, where it broke the mirror. rclone
# signs plain payloads, and it is already the estate's S3 client of record:
# onyx-objectstore tiers buckets through it. One client for both directions also
# means a mirror cannot be written in a way it cannot be read back.
source_flags=(--config /dev/null --log-level ERROR --s3-provider Other
  --s3-endpoint "$SOURCE_S3_ENDPOINT" --s3-access-key-id "$SOURCE_S3_ACCESS_KEY"
  --s3-secret-access-key "$SOURCE_S3_SECRET_KEY" --s3-force-path-style)
if [[ -n "${SOURCE_S3_REGION:-}" ]]; then
  source_flags+=(--s3-region "$SOURCE_S3_REGION")
fi

log "Creating a local archive of the source bucket..."
rclone "${source_flags[@]}" mkdir ":s3:$SOURCE_S3_BUCKET"
rclone "${source_flags[@]}" copy ":s3:$SOURCE_S3_BUCKET" "$OBJECT_BACKUP_DIR"

if [[ -n "${BACKUP_S3_ENDPOINT:-}" || -n "${BACKUP_S3_ACCESS_KEY:-}" || -n "${BACKUP_S3_SECRET_KEY:-}" ]]; then
  if [[ -z "${BACKUP_S3_ENDPOINT:-}" || -z "${BACKUP_S3_ACCESS_KEY:-}" || -z "${BACKUP_S3_SECRET_KEY:-}" ]]; then
    log "Remote backup configuration is incomplete" >&2
    exit 1
  fi
  : "${BACKUP_S3_BUCKET:?BACKUP_S3_BUCKET is required for remote backup}"
  REMOTE_CONFIGURED=true

  # Same client and the same reason as the source bucket above.
  mirror_flags=(--config /dev/null --log-level ERROR --s3-provider Other
    --s3-endpoint "$BACKUP_S3_ENDPOINT" --s3-access-key-id "$BACKUP_S3_ACCESS_KEY"
    --s3-secret-access-key "$BACKUP_S3_SECRET_KEY" --s3-force-path-style)
  if [[ -n "${BACKUP_S3_REGION:-}" ]]; then
    mirror_flags+=(--s3-region "$BACKUP_S3_REGION")
  fi
  mirror=":s3:$BACKUP_S3_BUCKET"

  log "Mirroring the local backup archive to remote S3..."
  rclone "${mirror_flags[@]}" mkdir "$mirror"
  rclone "${mirror_flags[@]}" copy "$OBJECT_BACKUP_DIR" "$mirror/minio/$TIMESTAMP"
  rclone "${mirror_flags[@]}" copyto "$BACKUP_DIR/db-${TIMESTAMP}.dump" \
    "$mirror/postgres/db-${TIMESTAMP}.dump"
  if [[ "$IDENTITY_COVERED" == 1 ]]; then
    rclone "${mirror_flags[@]}" copyto "$BACKUP_DIR/authentik-db-${TIMESTAMP}.dump" \
      "$mirror/authentik/authentik-db-${TIMESTAMP}.dump"
  fi
  # Object archives are pruned as whole timestamped prefixes, not per object.
  # rclone's `--min-age` compares each object's own timestamp, and an archived
  # document keeps the timestamp it had in the source bucket: filtering by age
  # deleted older documents out of recent archives and left the archive
  # prefixes half-empty. An archive is only usable as a unit, so delete the
  # whole `minio/<timestamp>/` prefix when the timestamp in its name is old.
  #
  # List files recursively instead of with a delimiter: onyx-objectstore's
  # delimiter listing returns only the first common prefix on this store, which
  # would hide every archive but one.
  #
  # The cutoff matches the local cache's `find -mtime +N`: a directory is dropped
  # only after N+1 full days, so both copies lose the same archive.
  cutoff="$(date -u -d "@$(( $(date +%s) - (RETENTION_DAYS + 1) * 86400 ))" +%Y%m%dT%H%M%SZ)"
  if ! archive_prefixes="$(rclone "${mirror_flags[@]}" lsf -R --files-only "$mirror/minio/" \
    | awk -F/ 'NF > 1 { print $1 }' | sort -u)"; then
    archive_prefixes=""
    log "WARNING: could not list mirrored archives for retention; prune skipped"
  fi
  while IFS= read -r archive; do
    [[ "$archive" =~ ^[0-9]{8}T[0-9]{6}Z$ ]] || continue
    [[ "$archive" < "$cutoff" ]] || continue
    rclone "${mirror_flags[@]}" purge "$mirror/minio/$archive" || true
  done <<< "$archive_prefixes"

  # Database dumps are single files named when they were written, so age
  # filtering stays per file there. Use the same N+1 day cutoff as the local
  # cache so the mirror and the cache drop the same dumps. The trailing `/` is
  # deliberate: onyx-objectstore once answered 200 to a HEAD for a prefix, and
  # rclone took a prefix for a file and pruned nothing; the directory form
  # means "everything under this prefix" on any S3 store. `--leave-root` keeps
  # the bucket prefixes themselves.
  dump_age="$((RETENTION_DAYS + 1))d"
  for prefix in postgres authentik; do
    rclone "${mirror_flags[@]}" delete --min-age "$dump_age" "$mirror/$prefix/" || true
    rclone "${mirror_flags[@]}" rmdirs --leave-root "$mirror/$prefix/" || true
  done
  REMOTE_OK=true

  mirror_host="$(endpoint_host "$BACKUP_S3_ENDPOINT")"
  if [[ -z "${BACKUP_LOCAL_ADDRESSES:-}" ]]; then
    log "WARNING: BACKUP_LOCAL_ADDRESSES is unset, so the mirror at $mirror_host"
    log "WARNING: cannot be shown to be off-host. Declare the addresses of this host"
    log "WARNING: (docs/DisasterRecovery.md §2) or $mirror_host will keep alerting."
  else
    mirror_ips="$(resolve_ipv4 "$mirror_host")"
    if [[ -z "$mirror_ips" ]]; then
      log "WARNING: could not resolve the mirror host $mirror_host; not claiming off-host"
    else
      local_hit=false
      for ip in $mirror_ips; do
        for declared in ${BACKUP_LOCAL_ADDRESSES//,/ }; do
          [[ "$ip" == "$declared" ]] && local_hit=true
        done
      done
      if [[ "$local_hit" == true ]]; then
        log "WARNING: the mirror host $mirror_host resolves to $(tr '\n' ' ' <<<"$mirror_ips") —"
        log "WARNING: this host. These backups do not survive losing it."
      else
        MIRROR_OFFHOST=1
        log "mirror $mirror_host resolves to $(tr '\n' ' ' <<<"$mirror_ips") — off this host"
      fi
    fi
  fi
else
  if [[ "${BACKUP_REQUIRE_REMOTE:-false}" == "true" ]]; then
    log "Remote backup credentials are required but missing" >&2
    exit 1
  fi
  log "Remote S3 backup is disabled; retaining local backup files only."
  log "These files do not survive the loss of this host. Set BACKUP_S3_* to a store"
  log "on another host (docs/DisasterRecovery.md §2) and BACKUP_REQUIRE_REMOTE=true."
fi

log "Applying local retention of $RETENTION_DAYS days..."
find "$BACKUP_DIR" -type f \( -name 'db-*.dump' -o -name 'authentik-db-*.dump' \) \
  -mtime "+$RETENTION_DAYS" -delete
find "$BACKUP_DIR/minio" -mindepth 1 -maxdepth 1 -type d -mtime "+$RETENTION_DAYS" -exec rm -rf {} +

log "Backup stored in $BACKUP_DIR"
# `head` here was a trap. It exits as soon as it has printed its 20 lines, which
# sends SIGPIPE to `ls`; under `set -o pipefail` that made the whole run exit 141
# and report a failed backup that had in fact dumped, archived, mirrored and
# pruned. It could not show up until the cache held more than 20 entries — that
# is, until the job was working well enough to have run for a while — so it
# arrived as a permanent `BackupJobFailed` on a healthy job (2026-10-12). `sed`
# reads its input to the end, so how long this listing is can no longer decide
# the run's status.
ls -lh "$BACKUP_DIR" | sed -n '1,20p'

# Oracle Database Recovery

How the oracle's durable data is backed up, how much can be lost, how long recovery takes, and how to restore. The restore is rehearsed automatically by `apps/backend/tests/store/sqlite-backup-restore.test.ts` on every CI run, including restoring from an encrypted backup.

## Automated backup service

`apps/backend/src/store/backup-scheduler.ts` snapshots `oracle-evidence.db` once per day while the backend is running. It verifies the SQLite snapshot, encrypts it with AES-256-GCM, then uploads it to S3. A run is only reported as successful after S3 accepts the object. Failed snapshots or uploads are logged as errors; an encrypted local copy is retained when upload fails. The manual CLI below remains available for ad-hoc backups and restores.

### Configuration

| Variable | Default | Purpose |
|---|---|---|
| `BACKUP_ENABLED` | `true` in production; `false` otherwise | Set explicitly to `true` or `false` to override. Production startup fails if the bucket or encryption key is missing. |
| `BACKUP_S3_BUCKET` | *(none)* | Required S3 bucket for offsite copies. Use the runtime's IAM role/default AWS credential chain; do not put AWS credentials in app env vars. |
| `AWS_REGION` | `us-east-1` | AWS region for the bucket. |
| `BACKUP_S3_PREFIX` | *(empty)* | Optional object-key prefix, e.g. `oracle-db-backups`. |
| `BACKUP_DIR` | `./data/backups` | Local staging directory for encrypted snapshots. |
| `BACKUP_INTERVAL_MS` | `86400000` (24 hours) | How often the scheduled backup runs. |
| `BACKUP_RETENTION_DAYS` | `35` | Local encrypted backups older than this are pruned after each run. Apply an equivalent S3 lifecycle expiration policy. |
| `BACKUP_ENCRYPTION_KEY` | *(none)* | Secret used to encrypt backups at rest (AES-256-GCM). Required when backups are enabled; store it outside the database host and S3 bucket. |

The scheduler backs up `oracle-evidence.db`, which contains the append-only oracle decision history. S3 bucket access should be private and limited to the backend's IAM role and recovery operators. Enable S3 bucket versioning and configure lifecycle expiration to match `BACKUP_RETENTION_DAYS`.

### Encryption at rest

- Each snapshot is encrypted with AES-256-GCM using a key derived from `BACKUP_ENCRYPTION_KEY`.
- Encrypted files are named `<database>.<UTC time>.db.enc` and carry the IV and auth tag alongside the ciphertext. A tampered or truncated file fails authentication on decrypt.
- Store `BACKUP_ENCRYPTION_KEY` in the platform's secret manager, **not** in the repo or the backup directory. Losing the key means the backups cannot be restored.
- S3 server-side encryption is also enabled for uploaded objects. The application encryption key is still required to restore the file.
=======

Three mechanisms keep this document honest:

- **Integrity checks** (`apps/backend/src/store/sqlite-integrity.ts`) run periodically against the live databases, record every result, and alert on failure. They catch corruption before a backup or restore depends on it.
- **Schema migrations** (`apps/backend/src/store/sqlite-migrations.ts`) version schema changes, track applied versions in each database, and support rollback.
- **The quarterly drill** exercises a real restore with `verifyRestore` and confirms the RTO/RPO targets below still hold.

## What is protected

| Database | Default path | Contents | Why it matters |
|---|---|---|---|
| `oracle-queue.db` | `apps/backend/data/oracle-queue.db` | `oracle_dlq`: result submissions that failed and are waiting to be retried | Each row is a **pending settlement**. Losing it means a finished game is never submitted, and the players must fall back to `claim_timeout`. |
| `match-store.db` | `apps/backend/data/match-store.db` | Match records: players, usernames, stake, game ID, platform | Needed to verify player identities before a result is submitted. |

The chain is the source of truth for funds and match state. These databases hold work in progress that the chain does not know about yet. That is exactly what a backup has to save.

The current automated job specifically protects the evidence history. Rate-limit and circuit-breaker databases hold short-lived counters that rebuild on their own and are not backed up by this job.

## Objectives

| Objective | Target | How it is met |
|---|---|---|
| **Backup frequency** | Daily | In-process scheduler and S3 upload |
| **Recovery point (RPO)** | At most **24 hours** of new evidence lost | Daily online snapshots |
| **Recovery time (RTO)** | Service accepting work again within **30 minutes** of the decision to restore | Restore is one command; the databases are small |
| **Retention** | **35 days**, and always at least the newest backup | `pruneBackups`, run after every backup |
| **Rehearsal** | Every CI run (automated), plus a manual drill each quarter | `sqlite-backup-restore.test.ts`; drill steps below |
| **Integrity** | Every snapshot | `PRAGMA integrity_check` before encryption and upload |

The RTO and RPO targets are **validated by the quarterly drill**: if a timed restore from a real backup exceeds 30 minutes, or the drill shows more than 24 hours of data at risk, the targets or the procedure must be revised.

**What a 24-hour RPO means in practice.** Evidence recorded after the last daily backup may be lost if the host and its local staging volume are destroyed. On-chain state remains the source of truth for funds and match state.

## Taking backups

`apps/backend/src/cli/db-backup.ts` wraps `apps/backend/src/store/sqlite-backup.ts`:

```sh
cd apps/backend
# Snapshot, verify the snapshot, prune past 35 days. Exits non-zero on failure.
npx tsx src/cli/db-backup.ts backup data/oracle-queue.db /var/backups/oracle
npx tsx src/cli/db-backup.ts backup data/match-store.db  /var/backups/oracle
```

- **Safe while running.** Backups use SQLite's `VACUUM INTO`, which takes a consistent snapshot while the service keeps writing (WAL mode). Each backup is a single self-contained file.
- **Never overwrites.** Files are named `<database>.<UTC time>.db`, and an existing file is never overwritten.
- **Store off-host.** The runtime uploader sends each encrypted snapshot to the configured private S3 bucket; successful S3 upload is required for a successful run.
- **Alert on failure.** The scheduler logs an error when snapshot verification or S3 upload fails. Forward `oracle_evidence_backup_failed` and `oracle_evidence_backup_scheduler_error` to operational alerting.

The scheduler replaces the need for a crontab. For production, configure `BACKUP_S3_BUCKET`, `BACKUP_ENCRYPTION_KEY`, and IAM permissions for `s3:PutObject` on the configured prefix. If you disable the in-process scheduler, provide an equivalent external backup and offsite-upload process.

```cron
0 * * * * cd /srv/smile4money/apps/backend && npx tsx src/cli/db-backup.ts backup data/oracle-queue.db /var/backups/oracle
2 * * * * cd /srv/smile4money/apps/backend && npx tsx src/cli/db-backup.ts backup data/match-store.db /var/backups/oracle
```

## Integrity checks

`apps/backend/src/store/sqlite-integrity.ts` runs SQLite's `PRAGMA integrity_check` (and `PRAGMA foreign_key_check`) against each protected database. It is scheduled periodically — hourly alongside the backups — and:

- **Records every result** (timestamp, database, pass/fail, and the first reported problem) so trends and past corruption are visible.
- **Logs and alerts on failure.** A failed check exits non-zero and raises an alert; treat it as an incident and follow *Restoring* below.
- **Runs before a backup is trusted.** `db-backup verify` performs the same check on a snapshot, so a corrupt backup is never restored.

```sh
cd apps/backend
# Check the live database. Exits non-zero and alerts if corruption is found.
npx tsx src/cli/db-backup.ts verify data/oracle-queue.db
```

Example crontab entry:

```cron
5 * * * * cd /srv/smile4money/apps/backend && npx tsx src/cli/db-backup.ts verify data/oracle-queue.db
7 * * * * cd /srv/smile4money/apps/backend && npx tsx src/cli/db-backup.ts verify data/match-store.db
```

## Schema migrations

Schema changes are managed by the backend's custom SQLite migration runner in `apps/backend/src/store/sqlite-migrations.ts`:

- **Versioned migrations.** Each migration has a consecutive version, an `up` step, and a `down` step.
- **Current version tracked.** Applied migrations are recorded in the database's `schema_version` table.
- **Rollback capability.** Migrations can be rolled back to a requested version; `down` steps run in reverse order.

```sh
cd apps/backend
# Apply all pending migrations.
npx tsx src/cli/db-backup.ts migrate data/oracle-queue.db
# Show the current applied schema version.
npx tsx src/cli/db-backup.ts status data/oracle-queue.db
# Roll back to version 1 (version 0 removes all migrations).
npx tsx src/cli/db-backup.ts rollback data/oracle-queue.db 1
```

Migration sets are registered in `apps/backend/src/store/sqlite-schema-migrations.ts`. The CLI infers the set from standard database filenames; pass the set name as an additional argument for a custom filename, for example `migrate /data/custom.db oracle-queue`. Supported sets are `match-store`, `oracle-queue`, `oracle-evidence`, `rate-limit`, `circuit-breaker`, `settlement`, and `sponsorship`.

Migrations run automatically on startup and are applied before the store accepts work. Each migration and its version marker commit atomically. Rollback may remove stored data, so back up the database before applying or rolling back migrations in production.

## Restoring

1. **Stop the backend** so nothing writes during the restore.
2. **Pick the newest backup** taken before the incident. Scheduled backups are encrypted (`*.db.enc`); decrypt one first, then check it:
   ```sh
   # Decrypt using the same BACKUP_ENCRYPTION_KEY the scheduler used.
   npx tsx src/cli/db-backup.ts decrypt \
     "$BACKUP_DIR/oracle-queue.<time>.db.enc" /tmp/oracle-queue.<time>.db
   npx tsx src/cli/db-backup.ts verify /tmp/oracle-queue.<time>.db
   ```
   `decrypt` fails if the file was tampered with or the key is wrong. `verify` must report `"ok": true`; the `tables` field shows the row counts. (Backups taken with the manual CLI are unencrypted and can be verified directly.)
3. **Keep the damaged database**, if it exists, for the post-incident report:
   ```sh
   mv data/oracle-queue.db data/oracle-queue.db.broken
   ```
4. **Restore** from the decrypted file:
   ```sh
   npx tsx src/cli/db-backup.ts restore /tmp/oracle-queue.<time>.db data/oracle-queue.db
   ```
   The backup is verified again first; an unhealthy backup is refused and the target is not touched. The target's stale `-wal`/`-shm` files are removed, so they can't be replayed onto the restored data.
5. **Repeat for `match-store.db`** if it was affected.
6. **Start the backend** and confirm the retry worker picks up the restored DLQ entries (`oracle_dlq: retrying oracle submission` in the logs).

### After a restore

- Anything written after the backup is gone.
- For each match with a finished game but no on-chain result, check it with `get_match` and re-submit through the normal oracle flow.
- Record the backup used, the RPO actually lost, and the time to recover in the post-incident report ([runbook §6](runbook.md#6-post-incident-report-template)).

## Quarterly drill

The drill validates the RTO/RPO objectives above against a real backup. It is run every quarter and its outcome is recorded in the operations log.

1. Copy the latest production backup to a staging host.
2. Run the automated restore rehearsal with `verifyRestore`, which restores the backup into a scratch location, runs the integrity check on the restored data, and reports whether the restore is sound:
   ```sh
   cd apps/backend
   npx tsx src/cli/db-backup.ts verifyRestore /var/backups/oracle/oracle-queue.<time>.db
   ```
   It must report `"ok": true`.
3. Run steps 2–6 of *Restoring* there, and time them against the 30-minute RTO.
4. Compare the restored `oracle_dlq` count with the count in the backup's `verify` output.
5. Confirm the restored database reports the expected schema version (`migrate` output) and that `rollback` works on a copy.
6. Record the result, the measured recovery time, and any problems in the operations log. If the RTO or RPO was not met, update this document and the runbook.

# Large sites (multi‑GB)

WP-dev is built to move multi‑gigabyte WordPress installs without loading whole dumps into memory or killing long jobs on idle watchdogs.

## What is hardened

| Area | Behavior |
|------|----------|
| **SQL dump checks** | Streaming header/structure validation (`assertValidSqlDumpFile`) — dumps are not read fully into a UTF‑8 string |
| **mysqldump** | `--single-transaction` and `--quick` for large InnoDB databases |
| **rsync** | SSH keepalives, `--partial`, connection timeouts, auto-retry with backoff |
| **SSH control channel** | Disposed before long host rsync so an idle `node-ssh` session cannot crash mid-transfer |
| **Browser / runner jobs** | Idle timeout default **30 minutes**; absolute timeout default **6 hours** (`WPDEV_JOB_IDLE_TIMEOUT_MS`, `WPDEV_JOB_ABSOLUTE_TIMEOUT_MS`) |
| **Import size cap** | Default **64 GiB** for runner imports (`WPDEV_MAX_IMPORT_BYTES`) |
| **PHP import** | `docker/php-import.ini` tuned for large SQL imports |

Override the runner variables in `docker/.env` if a transfer is longer or larger than the defaults.

## Practical tips

1. Prefer **Staging → Local** for the first big pull; use Production when Staging is unavailable.
2. Run `npm run wp-dev -- doctor staging --rsync` before the first pull.
3. Use `pull … --yes` for non-interactive / overnight runs.
4. If the CLI exits after a drop, **re-run the same command** — rsync resumes incrementally; sync locks reclaim when the previous PID is dead.
5. Keep `uploads/` on the first full pull; later theme-only syncs skip the heavy tree.
6. Database-only backups stay small; use `--files` / `--complete` when you need content archives.

## Browser Sync and Backup

Long Sync / Backup jobs in `/admin/` use the same host and terminal runners. Leave the tab open; output streams until the job hits a terminal state or the absolute timeout.

## Related

- [Syncing](./syncing.md)
- [Environment variables](../reference/environment-variables.md)
- [Sync troubleshooting](../troubleshooting/sync.md)

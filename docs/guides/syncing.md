# Syncing (pull and push)

WP-dev syncs **files** (rsync) and the **database** (export, import, URL search-replace) between your local Docker site and remote staging or production.

## What pull and push do

| Command | Direction | Files | Database |
|---------|-----------|-------|----------|
| `pull staging` | Remote → local | Yes | Yes |
| `pull production` | Remote → local | Yes | Yes |
| `push staging` | Local → remote | Yes | Yes |
| `push production` | Local → remote | Yes | Yes |

Before overwriting a database, WP-dev creates an automatic backup when possible.

## Typical workflow

```bash
npm run wp-dev -- up
npm run wp-dev -- validate --remote staging
npm run wp-dev -- pull staging
```

Open `local.url` from config in your browser.

## Host not set up yet

A Staging or Production host that still ends in `.invalid` is the Setup template, not a server. `pull` and `push` stop with “not set up yet” and do not ask you to pin that name in `~/.ssh/known_hosts`. Save a real host on Setup (or in `wp-dev.config.json`), connect once with OpenSSH, then sync.

## Dry run (preview only)

```bash
npm run wp-dev -- pull production --dry-run
npm run wp-dev -- push staging --dry-run
npm run wp-dev -- sync-preview pull production
npm run wp-dev -- sync-preview push staging --json
```

## Theme-only deploy (safer for production)

Full `push production` overwrites the remote database. For day-to-day theme work:

```bash
npm run wp-dev -- theme build
npm run wp-dev -- push theme production --build
npm run wp-dev -- pull theme production
```

See [Theme deploy](./theme-deploy.md).

## First pull (large sites)

```bash
npm run wp-dev -- doctor staging --rsync
npm run wp-dev -- pull staging --yes
```

Use **`--yes`** for production (required in non-interactive / scripted runs). Large `uploads/` trees can take tens of minutes to hours.

**Slow links / shared hosting / multi‑GB:**

- rsync uses SSH keepalives, keeps partial files (`--partial`), and **auto-retries** on connection drops (with backoff).
- SQL dumps are validated by **streaming** (not a full in-memory read).
- mysqldump uses `--single-transaction` / `--quick`.
- The SSH control session is closed before long host rsync so an idle channel cannot crash the CLI mid-transfer.
- Browser Sync/Backup jobs allow long idle gaps (default 30 minutes) and up to ~6 hours absolute — see [Large sites](./large-sites.md).

Re-runs are incremental. If a pull still dies (process kill), run the same command again — WP-dev reclaims a sync lock when the previous PID is dead.

Prefer `local.composeProjectName` (e.g. `myproject-wpdev`) if Docker volumes collide with another stack using the same `project` id.

## First pull checklist

1. `npm start`, then **Environments**: Generate SSH key, upload the public key, Probe/Save real SSH host, user, and site URL (or `wp-dev init`).
2. Pin the host key once with OpenSSH — [SSH setup](../getting-started/ssh.md).
3. `npm run wp-dev -- doctor` (add `--rsync` for pull dry-run).
4. Open `local.url`. If pull fails with **Permission denied** under `wordpress/`, run `wp-dev up` again (auto-reconciles) or `wp-dev doctor --filesystem`.
5. `npm run wp-dev -- pull production --yes` (or `pull staging` with `--confirm-host=<staging.host>` when non-interactive).
6. If warned about **table prefix**, set `WORDPRESS_TABLE_PREFIX` in `docker/.env`, then `down` and `up`.

## URL search-replace

`staging.url` and `production.url` in config must match what the remote database stores for `siteurl` and `home`. Pull rewrites those URLs toward `local.url`.

`wp-config.php` is **not** synced on pull. If the remote uses a custom table prefix, set `WORDPRESS_TABLE_PREFIX` in `docker/.env`.

## Push to empty staging

If no WordPress exists at `staging.path` yet, the first `push staging` may seed files only. Finish the remote installer, then push again for database + search-replace.

## Rollback after a bad sync

| Problem | Fix |
|---------|-----|
| Bad local DB after pull | `wp-dev restore local <pre-pull-backup.sql>` — path printed during pull |
| Bad remote DB after push | `wp-dev restore production <pre-push-backup.sql>` |
| Partial file sync | Fix the error and re-run, or restore from `wp-dev backup` |

Backups live under `~/.wp-dev/backups/<project>/`.

## Sync rules

Control what files are excluded:

```bash
npm run wp-dev -- sync-rules
npm run wp-dev -- sync-scan
```

See [Sync rules](../features/sync-rules.md).

## Failure recovery

See [Sync troubleshooting](../troubleshooting/sync.md) and [Backups](./backups.md).

## Related

- [Environments](./environments.md)
- [Large sites](./large-sites.md)
- [SSH setup](../getting-started/ssh.md)
- [Shared hosting](./shared-hosting.md)

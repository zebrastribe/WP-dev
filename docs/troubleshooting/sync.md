# Sync troubleshooting

## Empty SQL dump after pull

**Symptoms:** Pull finishes but database is empty or import fails.

**Cause:** WP-CLI error on remote, wrong `path`, or permissions.

**Fix:** Check `logs/wp-dev.log`. Run `validate --remote staging`. Verify `wp` works on server.

**Verify:** `npm run wp-dev -- status` shows WordPress installed.

---

## Wrong URLs after pull

**Symptoms:** Links point to production URL or wrong localhost port.

**Fix:** Ensure `local.url` and `production.url` are correct. Run `up` to sync URLs.

```bash
npm run wp-dev -- doctor --local-http
```

---

## Partial sync after failure

**Symptoms:** Pull/push stopped mid-way.

**Database:** WP-dev rolls back from pre-pull/pre-push backup when possible — path in CLI output.

**Files:** Connection drops are auto-retried (SSH keepalive + `--partial` + backoff). If the CLI still exits, re-run the same command — rsync resumes incrementally. Or restore from `wp-dev backup --files`.

---

## Browser Sync/Backup dies on a large site

**Symptoms:** Job stops with idle or absolute timeout in the runner output.

**Fix:** Raise `WPDEV_JOB_IDLE_TIMEOUT_MS` / `WPDEV_JOB_ABSOLUTE_TIMEOUT_MS` in `docker/.env`, restart runners (`wp-dev down` / `up`), and re-run. See [Large sites](../guides/large-sites.md).

---

## Host ends in `.invalid`

**Symptoms:** Pull/push says the host is not set up yet.

**Fix:** Open **Environments**, replace the placeholder with a real SSH host, Probe, Save. Placeholders must not be pinned in `known_hosts`.

---

## Table prefix mismatch

**Symptoms:** Pull warns about prefix; tables not found.

**Fix:** Set `WORDPRESS_TABLE_PREFIX` in `docker/.env`, then:

```bash
npm run wp-dev -- down
npm run wp-dev -- up
```

---

## Related

- [Syncing guide](../guides/syncing.md)
- [Large sites](../guides/large-sites.md)
- [Backups](../guides/backups.md)

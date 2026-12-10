# Environments

WP-dev knows three environment names: **local**, **staging**, and **production**.

In the browser admin the first tab is labeled **Environments** (URL hash `#setup` still works). Setup is **knife-tip**: one form for SSH keys, domains, and ports — not a multi-step quiz.

## Local

- Runs in Docker on your machine.
- URL: `local.url` in `wp-dev.config.json` (for example `http://localhost:8888`).
- Must stay in sync with `WP_PORT` in `docker/.env`. Changing the port in Environments updates both when you Save.
- Files: `wordpress/` folder in the repo.
- Start with `wp-dev up` (or `npm start`), stop with `wp-dev down`.
- If a reserved port is busy: `wp-dev up --relocate-ports` picks free ports and rewrites `local.url`.

## Staging and production

- **Remotes** for `pull` and `push` only.
- WP-dev does **not** create or host these servers.
- Config fields: `host`, `user`, `path`, `url` (and optional `identityFile`, `port`) under `staging` or `production`.
- Placeholder values in the example config (hosts ending in `.invalid`) are intentional until you set real servers. Sync stops with “not set up yet” and does not pin those names in `known_hosts`.

### SSH key on Environments

1. Click **Generate SSH key** (ed25519 under `~/.ssh/` unless you already have a project key).
2. **Copy public key** into the host’s SSH keys panel (or `authorized_keys`).
3. Connect once with OpenSSH so the host key is pinned — see [SSH setup](../getting-started/ssh.md).
4. Enter host, user, and site URL. Leave **path** empty if you want **Probe** to discover the WordPress root.
5. Probe, then Save.

PEM paste and non-default SSH ports live under advanced SSH settings on the same form.

## Second local site

Run another **clone** of WP-dev with a different:

- `project` id in config
- `WP_PORT` in `docker/.env`
- `local.url`

Each clone is an isolated Docker Compose project. Prefer `local.composeProjectName` if volume names collide.

## Staging vs production URL in config

`staging.url` and `production.url` are used for database search-replace during sync. They must match the URLs stored in that environment’s WordPress database.

## Optional remote database settings

For first-time remote bootstrap via `push staging`, you can set:

```json
"staging.db": {
  "host": "…",
  "name": "…",
  "user": "…",
  "password": "…",
  "prefix": "wp_"
}
```

Keep staging and production databases separate.

## Related

- [Configuration reference](../reference/configuration.md)
- [Browser admin](./browser-admin.md)
- [Syncing](./syncing.md)
- [Large sites](./large-sites.md)

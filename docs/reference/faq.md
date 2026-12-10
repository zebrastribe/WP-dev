# FAQ

## What is WP-dev?

A local WordPress stack (Docker) plus SSH sync for your own Staging and Production servers. Use the browser **Environments** tab or the CLI (`wp-dev`).

WP-dev does **not** host your staging or production sites. Shared org backups and hosted jobs live in the optional [WP-dev Cloud](https://github.com/zebrastribe/WP-dev-cloud) repo.

## Do I need Docker?

Yes. WP-dev uses Docker Compose for MySQL, WordPress, and helper services.

## Can I use LocalWP instead?

WP-dev is its own stack. It does not integrate with LocalWP. You can migrate by pulling your remote site into WP-dev’s `wordpress/` folder.

## What platforms are supported?

Linux, macOS, and Windows (via WSL2 — run wp-dev inside the Linux distro, not native Windows shells).

## How do I install?

```bash
git clone https://github.com/zebrastribe/WP-dev.git
cd WP-dev
npm start
```

See [Installation](../getting-started/installation.md).

## How do I update WP-dev?

```bash
npm run wp-dev -- update
```

Your site in `wordpress/` is not replaced. See [Update guide](../getting-started/update.md).

## How do I connect SSH?

In **Environments**, Generate SSH key, copy the public key to your host, Probe, and Save — or use `ssh-keygen` and `wp-dev init`. See [SSH setup](../getting-started/ssh.md).

## How do I sync my live site?

```bash
npm run wp-dev -- init
npm run wp-dev -- pull production --yes
```

See [Syncing](../guides/syncing.md).

## How do I push changes?

```bash
npm run wp-dev -- push staging
```

Use `push theme production` for theme-only deploys. Full `push production` overwrites the remote database.

## How do I restore a backup?

```bash
npm run wp-dev -- restore local /path/to/backup.sql
```

See [Backups](../guides/backups.md).

## Where is my project stored?

- **Tool:** the git clone (for example `~/Projects/WP-dev`).
- **WordPress files:** `wordpress/` in that clone.
- **Backups:** `~/.wp-dev/backups/<project>/`.
- **Config:** `wp-dev.config.json` and `docker/.env` in the clone (gitignored).

## How do I remove a project?

1. `npm run wp-dev -- down`
2. Delete the clone folder (or keep it and remove `wordpress/` if you only want to reset the site).
3. Optional: remove `~/.wp-dev/backups/<project>/`.

## What is the browser admin?

`http://localhost:8888/admin/` — Environments, Sync, Backup, Update. See [Browser admin](../guides/browser-admin.md).

## Port 8888 is busy — what now?

Change `WP_PORT` in `docker/.env` and `local.url` in config (Environments Save keeps them aligned), or run `wp-dev up --relocate-ports`.

## Who creates my SSH keys?

You can **Generate SSH key** on Environments (or Cloud Environments). Or create one yourself with `ssh-keygen`. WP-dev never uploads the private key to a host.

## Can it handle multi‑GB sites?

Yes — streaming SQL checks, long runner timeouts, rsync partial/retry, and tuned dumps/imports. See [Large sites](../guides/large-sites.md).

## Where is the full command list?

[Command reference](./commands.md)

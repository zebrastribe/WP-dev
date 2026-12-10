# WP-dev

WordPress on your computer. Connect your own Staging and Production over SSH when you are ready. This project does not host those servers.

## Who it is for

- Agencies and freelancers who keep a local copy of a client site
- Anyone who wants pull / push over SSH without a separate “local WordPress” product
- Teams that later use [WP-dev Cloud](https://github.com/zebrastribe/WP-dev-cloud) for shared backups and deploys (optional, separate repo)

## What you get

| Piece | Role |
|-------|------|
| **Local WordPress** | Docker stack on this machine (`wordpress/` + MySQL) |
| **Environments** | One browser form: SSH keys, site URLs, and local ports |
| **Sync** | Full site pull (and Staging push); day-to-day work is often **Theme files** only |
| **Backup** | Database, content, or complete snapshots under `~/.wp-dev/backups/` |
| **CLI** | Same actions as the browser: `npm run wp-dev -- …` |

There is **no** full-site copy from this computer to Production. Theme files to Production are fine; a full Production push replaces the remote database and is CLI-only with care.

## Requirements

- [Docker](https://www.docker.com/products/docker-desktop/) (Engine + Compose v2)
- [Node.js 20+](https://nodejs.org/)
- Linux, macOS, or Windows via **WSL2** (run inside the Linux distro)

## First run

```bash
git clone https://github.com/zebrastribe/WP-dev.git
cd WP-dev
npm start
```

When it says Ready, open the address it prints (usually `http://localhost:8888/admin/`). You can close the terminal; WordPress keeps running.

1. Unlock admin if asked (`WPDEV_ADMIN_SAVE_TOKEN` in `docker/.env`).
2. Open **Environments**.
3. **Generate SSH key**, copy the public key into your host’s SSH keys panel.
4. Fill Production (and Staging if you have it): SSH host, user, site URL. Path can wait — **Probe** fills it when it can.
5. Save. Then **Backup** and **Sync** work.

A host that still ends in `.invalid` is a placeholder, not a server. Pull and push stop before SSH until you save a real host.

## Day to day

- **Theme files** — copy CSS/JS without replacing the database (default Sync path for production work).
- **Full site** — Staging ↔ this computer, or Production → this computer. Prefer Staging for experiments.
- Leave the four primary tabs for everyday work: **Environments**, **Sync**, **Backup**, **Update**. Extra controls live under Advanced.

## Docs

Full manual: [docs/README.md](docs/README.md)

| Start here | Topic |
|------------|--------|
| [Installation](docs/getting-started/installation.md) | Docker, clone, verify |
| [Your first project](docs/getting-started/first-project.md) | Environments walkthrough |
| [SSH](docs/getting-started/ssh.md) | Keys, host pin, Probe |
| [Syncing](docs/guides/syncing.md) | Pull / push and large sites |
| [Browser admin](docs/guides/browser-admin.md) | Tabs, security, checklist |

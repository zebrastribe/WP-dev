# Your first project

Goal: WordPress running locally, then optional SSH so Backup and Sync work.

## 1. Start

From the folder with `package.json`:

```bash
npm start
```

When it says Ready, open the address it prints. The usual admin page is `http://localhost:8888/admin/`. You can close the terminal. WordPress keeps running.

## 2. Environments (knife-tip setup)

Open **Environments** (first primary tab). There is **one form** — no workflow quiz and no step rail.

Fill what you need:

| Area | What to enter |
|------|----------------|
| **Local** | Port / URL for this computer (matches `WP_PORT` / `local.url`) |
| **SSH key** | **Generate SSH key**, then **Copy public key** into your host’s SSH keys panel |
| **Production** | SSH host, user, site URL. Path can be empty — **Probe** fills it when possible |
| **Staging** | Same fields, or leave Staging off until you have a server |

**Probe** checks SSH and WordPress path. **Save** writes `wp-dev.config.json`.

> **Tip:** If **Save** asks for a token, copy `WPDEV_ADMIN_SAVE_TOKEN` from `docker/.env`:
> ```bash
> grep WPDEV_ADMIN_SAVE_TOKEN docker/.env
> ```

Placeholder hosts ending in `.invalid` mean “not set up yet.” Sync will refuse them until you save a real host.

Compose paths, terminal login, and DNS stay under **Advanced** — the site and the servers stay on Environments.

## 3. Open WordPress

Visit the URL in `wp-dev.config.json` → `local.url` (for example `http://localhost:8888`).

- **New empty database:** complete the WordPress installer in the browser.
- **Existing site:** finish Environments (or `wp-dev init`), pin the host key once with OpenSSH, then see [Syncing](../guides/syncing.md).

## 4. Check status

```bash
npm run wp-dev -- status
```

Shows Docker health, whether WordPress is installed, and recent backups.

## Terminal alternative to the wizard

```bash
npm run wp-dev -- init
```

Interactive prompts write `wp-dev.config.json` without the browser. You can still generate a key from Environments later, or with `ssh-keygen` — see [SSH setup](./ssh.md).

## Two common paths

### A — Local site only (no server yet)

1. Complete steps 1–3 (skip remote SSH or leave placeholders).
2. Develop locally.
3. When you have a server, return to Environments, upload the public key, Probe, Save, then [Syncing](../guides/syncing.md).

### B — Copy an existing site from staging or production

1. Complete steps 1–2 with real SSH host, user, and site URL.
2. [Pin the host key](./ssh.md) once with OpenSSH.
3. `npm run wp-dev -- validate --remote staging` — verify connection (safer than touching production first).
4. `npm run wp-dev -- pull staging` — downloads files and database (or use Sync in the browser).

See the [first pull checklist](../guides/syncing.md#first-pull-checklist) for shared hosting and multi‑GB tips.

## Where files live

| Path | What it is |
|------|------------|
| `wp-dev.config.json` | Project settings (gitignored) |
| `docker/.env` | Ports and secrets (gitignored) |
| `wordpress/` | Your local WordPress files |
| `logs/` | WP-dev log files |
| `~/.wp-dev/backups/<project>/` | Backup store |

Always run `wp-dev` commands from the **repo root**.

## Next steps

- [SSH setup](./ssh.md)
- [Environments guide](../guides/environments.md)
- [Syncing guide](../guides/syncing.md)
- [Browser admin](../guides/browser-admin.md)
- [FAQ](../reference/faq.md)

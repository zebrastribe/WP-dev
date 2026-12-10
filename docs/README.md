# WP-dev documentation

Welcome. This is the full manual for [WP-dev](../README.md). The [README](../README.md) is only the front door — start there, then come here when you need more detail.

## New here?

| I want to… | Start here |
|------------|------------|
| Install WP-dev and open my first site | `npm start`, then [Getting started](./getting-started/installation.md) |
| Fill Environments (SSH, domains, ports) | [Your first project](./getting-started/first-project.md) → [Environments](./guides/environments.md) |
| Connect SSH and pull a live site | [SSH setup](./getting-started/ssh.md) → [Syncing guide](./guides/syncing.md) |
| Move a multi‑GB site | [Large sites](./guides/large-sites.md) |
| Fix something that broke | [Troubleshooting](./troubleshooting/index.md) |
| Look up a command | [Command reference](./reference/commands.md) |
| Change config or env vars | [Configuration](./reference/configuration.md) · [Environment variables](./reference/environment-variables.md) |

## Documentation map

### Getting started

- [Installation](./getting-started/installation.md)
- [Your first project](./getting-started/first-project.md)
- [SSH keys and server access](./getting-started/ssh.md)
- [Update WP-dev](./getting-started/update.md)

### Guides

- [Syncing (pull and push)](./guides/syncing.md)
- [Large sites (multi‑GB)](./guides/large-sites.md)
- [Backups and restore](./guides/backups.md)
- [Environments (local, staging, production)](./guides/environments.md)
- [Permissions and ownership](./guides/permissions.md)
- [Ports and networking](./guides/ports.md)
- [Browser admin (Environments, Sync, Backup, Update)](./guides/browser-admin.md)
- [Theme-only deploy](./guides/theme-deploy.md)
- [Shared hosting (Simply, UnoEuro-style)](./guides/shared-hosting.md)
- [PHP versions (local / staging / production)](./guides/php-versions.md)

### Features

- [Service manager](./features/service-manager.md)
- [Filesystem manager](./features/filesystem-manager.md)
- [Sync rules and exclusions](./features/sync-rules.md)

### Troubleshooting

- [Common problems](./troubleshooting/index.md)
- [SSH issues](./troubleshooting/ssh.md)
- [Permission issues](./troubleshooting/permissions.md)
- [Port conflicts](./troubleshooting/ports.md)
- [Sync failures](./troubleshooting/sync.md)

### Reference

- [Command reference](./reference/commands.md)
- [Configuration (`wp-dev.config.json`)](./reference/configuration.md)
- [Environment variables (`docker/.env`)](./reference/environment-variables.md)
- [FAQ](./reference/faq.md)

### Developer

- [Architecture overview](./developer/architecture.md)
- [Project structure](./developer/project-structure.md)
- [Contributing](./developer/contributing.md)
- [Testing](./developer/testing.md)
- [Release and CI](./developer/release.md)
- [Documentation style guide](./developer/style-guide.md)
- [Documentation maintenance](./developer/maintenance.md)
- [Documentation inventory](./developer/inventory.md)

### Related

- [Admin UI (developer)](./admin/README.md)
- [Theme deploy (maintainer)](./theme-deploy-for-all-users.md)

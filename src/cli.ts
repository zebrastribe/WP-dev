#!/usr/bin/env node
import { Command } from "commander";
import { loadConfig } from "./config/load.js";
import type { LoadedConfig } from "./config/load.js";
import type { RemoteEnvName } from "./config/schema.js";
import { cmdUp } from "./commands/up.js";
import { cmdDown } from "./commands/down.js";
import { cmdPull } from "./commands/pull.js";
import { cmdPush } from "./commands/push.js";
import { cmdBackup, type BackupTarget } from "./commands/backup.js";
import { cmdRestore, type RestoreTarget } from "./commands/restore.js";
import { cmdSetupFromBackup } from "./commands/setup-from-backup.js";
import { COMPANION_BEACON_PORT, startCompanionBeacon } from "./companion/beacon.js";
import { cmdLogs } from "./commands/logs.js";
import { cmdInit } from "./commands/init.js";
import { cmdStatus } from "./commands/status.js";
import { cmdValidate } from "./commands/validate.js";
import { cmdQuickstart } from "./commands/quickstart.js";
import { cmdSimplySetupStagingDns, cmdSimplyTest } from "./commands/simply.js";
import { cmdStagingHttpAuth } from "./commands/staging-http-auth.js";
import {
  cmdFixPermissions,
  cmdFixRuntimeWritePermissions,
} from "./commands/fix-permissions.js";
import { cmdDoctor } from "./commands/doctor.js";
import { cmdSupervisorRun, cmdSupervisorStatus } from "./commands/supervisor.js";
import { cmdServices } from "./commands/services.js";
import { cmdSyncPreview, cmdSyncRules, cmdSyncScan } from "./commands/sync-preview.js";
import { cmdUpdate } from "./commands/update.js";
import { cmdSiteUpdateApply, cmdSiteUpdateCheck } from "./commands/site-update.js";
import { cmdDeployRepo } from "./commands/deploy-repo.js";
import { cmdRepoBranches } from "./commands/repo-branches.js";
import { cmdSslDisable, cmdSslEnable } from "./commands/ssl.js";
import { cmdPhpRollback, cmdPhpSet, cmdPhpShow, cmdPhpValidate } from "./commands/php.js";
import { cmdImportBuild } from "./commands/import/build.js";
import { cmdImportIngest } from "./commands/import/ingest.js";
import { cmdImportPush } from "./commands/import/push.js";
import { cmdThemeBuild } from "./commands/theme-build.js";
import { cmdPushTheme } from "./commands/push-theme.js";
import { cmdPullTheme } from "./commands/pull-theme.js";
import { ensureWpDevConfigJson } from "./config/load.js";
import { hydrateSimplyApiKeyFromComposeEnv, hydrateStagingDbFromComposeEnv } from "./services/simply.js";
import { initLogger, logError, logInfo } from "./utils/logger.js";

function parseRemoteEnv(s: string): RemoteEnvName {
  if (s === "staging" || s === "production") return s;
  throw new Error(`Invalid environment "${s}". Use staging or production.`);
}

function parseBackupTarget(s: string): BackupTarget {
  if (s === "staging" || s === "production" || s === "local") return s;
  throw new Error(`Invalid target "${s}". Use local, staging, or production.`);
}

function parseRestoreTarget(s: string): RestoreTarget {
  return parseBackupTarget(s);
}

/** Load wp-dev.config.json, init file logger, run command, log outcome (use for all non-init commands). */
async function runWithConfig(
  label: string,
  run: (loaded: LoadedConfig) => Promise<void>,
): Promise<void> {
  const loaded = loadConfig();
  hydrateSimplyApiKeyFromComposeEnv(loaded.configDir, loaded.config);
  hydrateStagingDbFromComposeEnv(loaded.configDir, loaded.config);
  initLogger(loaded.configDir);
  logInfo(`command ${label}`);
  let threw = false;
  try {
    await run(loaded);
  } catch (e) {
    threw = true;
    const short = e instanceof Error ? e.message : String(e);
    const detail = e instanceof Error ? e.stack || e.message : String(e);
    // Expected refusals: message only (no stack in UI/runner panel). Unexpected: keep stack in the log.
    const expectedRefuse =
      /^(Restore refused|Backup file not found|Path safety FAIL|Refusing to |SSH host |SSH authentication failed|SSH key |Configured SSH key|Invalid JSON in |Invalid config in |rsync pull failed|rsync push failed)/i.test(
        short,
      ) || /user aborted/i.test(short);
    // logError mirrors to stderr once — enough for CLI + runner panel (no extra console.error).
    logError(expectedRefuse ? short : detail);
    const code = process.exitCode && process.exitCode !== 0 ? process.exitCode : 1;
    process.exitCode = code;
    // Do not rethrow: avoids duplicate fatal: line and Node stack dump in the admin job panel.
  }
  // Log outcome after try/catch so we always log the final exit status.
  // Commands that abort cleanly (e.g. refused confirm) set exitCode without throwing.
  const exitCode = process.exitCode ?? 0;
  if (threw || exitCode !== 0) {
    logInfo(`command ${label} finished exit=${exitCode}`);
  } else {
    logInfo(`command ${label} finished ok`);
  }
}

async function main(): Promise<void> {
  const program = new Command();
  program
    .name("wp-dev")
    .description("WordPress local Docker + pull/push staging & production (wp-dev)")
    .version("0.1.0");

  program
    .command("init")
    .description(
      "Interactively set project id, local URL, staging/production SSH (updates wp-dev.config.json; no pull)",
    )
    .action(async () => {
      try {
        await cmdInit();
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        try {
          const dir = ensureWpDevConfigJson();
          initLogger(dir);
          logError(`init failed: ${msg}`);
        } catch {
          /* no project root */
        }
        console.error(msg);
        process.exitCode = 1;
      }
    });

  const simply = program
    .command("simply")
    .description(
      "Simply.com REST API (domains/hosting) — https://www.simply.com/en/docs/api/",
    );

  simply
    .command("test")
    .description("Verify API credentials (GET /my/products/)")
    .action(async () => {
      await runWithConfig("simply test", cmdSimplyTest);
    });

  simply
    .command("setup-staging-dns")
    .description(
      "Simply.com: A record <label>.<apex> + update staging URL / SSH hints in wp-dev.config.json",
    )
    .argument("[apex]", "e.g. north.example — default: hostname from production.url")
    .option(
      "--keep-existing-dns",
      "If that hostname already has DNS at Simply, keep it and only update wp-dev config (no overwrite)",
    )
    .option(
      "--staging-label <name>",
      'DNS label before apex (default: staging). Example: dev → dev.<apex>',
    )
    .action(
      async (
        apex: string | undefined,
        opts: { keepExistingDns?: boolean; stagingLabel?: string },
      ) => {
        const flags = [
          opts.keepExistingDns ? " --keep-existing-dns" : "",
          opts.stagingLabel ? ` --staging-label ${opts.stagingLabel}` : "",
        ].join("");
        const label = `simply setup-staging-dns${apex?.trim() ? ` ${apex.trim()}` : ""}${flags}`;
        await runWithConfig(label, (loaded) =>
          cmdSimplySetupStagingDns(loaded, apex, {
            keepExistingDns: Boolean(opts.keepExistingDns),
            stagingLabel: opts.stagingLabel,
          }),
        );
      },
    );

  program
    .command("up")
    .description("Start local WordPress (service manager startup state machine)")
    .option(
      "--relocate-ports",
      "Allow automatic port reassignment when reserved ports are busy",
    )
    .option(
      "--reclaim-ports",
      "Terminate orphaned wp-dev listeners on reserved ports before startup",
    )
    .action(async (opts: { relocatePorts?: boolean; reclaimPorts?: boolean }) => {
      const flags = [
        opts.relocatePorts ? " --relocate-ports" : "",
        opts.reclaimPorts ? " --reclaim-ports" : "",
      ].join("");
      await runWithConfig(`up${flags}`, (loaded) =>
        cmdUp(loaded, {
          relocatePorts: Boolean(opts.relocatePorts),
          reclaimPorts: Boolean(opts.reclaimPorts),
        }),
      );
    });

  const ssl = program.command("ssl").description("Manage localhost HTTPS for the local Docker stack");

  ssl
    .command("enable")
    .description("Enable localhost HTTPS using mkcert and update local.url")
    .action(async () => {
      await runWithConfig("ssl enable", cmdSslEnable);
    });

  ssl
    .command("disable")
    .description("Disable localhost HTTPS and switch local.url back to HTTP")
    .action(async () => {
      await runWithConfig("ssl disable", cmdSslDisable);
    });

  const stagingHttpAuth = program
    .command("staging-http-auth")
    .description(
      "Protect staging URL with Apache HTTP basic auth (.htaccess + .htpasswd); credentials in staging.httpAuth",
    );

  stagingHttpAuth
    .command("enable")
    .description("Generate/save credentials if needed and apply HTTP auth on the staging host")
    .action(async () => {
      await runWithConfig("staging-http-auth enable", (loaded) =>
        cmdStagingHttpAuth(loaded, "enable"),
      );
    });

  stagingHttpAuth
    .command("apply")
    .description("Re-apply existing staging.httpAuth credentials to the staging host")
    .action(async () => {
      await runWithConfig("staging-http-auth apply", (loaded) =>
        cmdStagingHttpAuth(loaded, "apply"),
      );
    });

  stagingHttpAuth
    .command("disable")
    .description("Remove WP-dev HTTP auth block and .htpasswd from staging")
    .action(async () => {
      await runWithConfig("staging-http-auth disable", (loaded) =>
        cmdStagingHttpAuth(loaded, "disable"),
      );
    });

  stagingHttpAuth
    .command("show")
    .description("Show staging HTTP auth username and masked password")
    .action(async () => {
      await runWithConfig("staging-http-auth show", (loaded) =>
        cmdStagingHttpAuth(loaded, "show"),
      );
    });

  const php = program
    .command("php")
    .description("Manage PHP version for local Docker or remote hosts (with rollback)");

  const parsePhpEnv = (raw: string | undefined): "local" | "staging" | "production" => {
    const v = (raw ?? "local").trim().toLowerCase();
    if (v === "local" || v === "staging" || v === "production") return v;
    throw new Error(`Invalid --env "${raw}". Use local, staging, or production.`);
  };

  php
    .command("show")
    .description("Show current PHP version / change strategy for an environment")
    .option("--env <name>", "local | staging | production", "local")
    .option("--json", "Machine-readable status (for admin UI)")
    .action(async (opts: { env?: string; json?: boolean }) => {
      const env = parsePhpEnv(opts.env);
      await runWithConfig(`php show --env ${env}`, (loaded) =>
        cmdPhpShow(loaded, { env, json: Boolean(opts.json) }),
      );
    });

  php
    .command("validate")
    .description("Validate a PHP version (local Docker tags, or remote host strategy)")
    .argument("<version>", "e.g. 8.2, 8.3, 8.4, 8.5")
    .option("--env <name>", "local | staging | production", "local")
    .action(async (version: string, opts: { env?: string }) => {
      const env = parsePhpEnv(opts.env);
      await runWithConfig(`php validate ${version} --env ${env}`, (loaded) =>
        cmdPhpValidate(loaded, version, { env }),
      );
    });

  php
    .command("set")
    .description("Set PHP version (saves rollback snapshot first)")
    .argument("<version>", "e.g. 8.2, 8.3, 8.4, 8.5")
    .option("--env <name>", "local | staging | production", "local")
    .option("--restart", "Local only: down+up after changing docker/.env")
    .option("--yes", "Skip production confirmation")
    .action(async (version: string, opts: { env?: string; restart?: boolean; yes?: boolean }) => {
      const env = parsePhpEnv(opts.env);
      await runWithConfig(`php set ${version} --env ${env}`, (loaded) =>
        cmdPhpSet(loaded, version, {
          env,
          restart: Boolean(opts.restart),
          yes: Boolean(opts.yes),
        }),
      );
    });

  php
    .command("rollback")
    .description("Restore previous PHP selector / docker PHP version after a failed set")
    .option("--env <name>", "local | staging | production", "local")
    .option("--restart", "Local only: down+up after restore")
    .option("--yes", "Skip production confirmation")
    .action(async (opts: { env?: string; restart?: boolean; yes?: boolean }) => {
      const env = parsePhpEnv(opts.env);
      await runWithConfig(`php rollback --env ${env}`, (loaded) =>
        cmdPhpRollback(loaded, {
          env,
          restart: Boolean(opts.restart),
          yes: Boolean(opts.yes),
        }),
      );
    });

  program
    .command("down")
    .description(
      "Stop local WordPress (docker compose down) — frees the published WP_PORT for this clone",
    )
    .option(
      "--remove-orphans",
      "Remove containers for this Compose project not defined in the current compose file",
    )
    .action(async (opts: { removeOrphans?: boolean }) => {
      const ro = Boolean(opts.removeOrphans);
      await runWithConfig(`down${ro ? " --remove-orphans" : ""}`, (loaded) =>
        cmdDown(loaded, { removeOrphans: ro }),
      );
    });

  program
    .command("services")
    .description("Show service registry, ports, and supervisor health")
    .action(async () => {
      await runWithConfig("services", cmdServices);
    });

  const supervisor = program
    .command("supervisor")
    .description("WP-dev service manager (lifecycle daemon)");

  supervisor
    .command("status")
    .description("Show supervisor lock, registry, and managed services")
    .action(async () => {
      await runWithConfig("supervisor status", cmdSupervisorStatus);
    });

  supervisor
    .command("run")
    .description("Run the supervisor daemon in the foreground (internal)")
    .action(async () => {
      await runWithConfig("supervisor run", cmdSupervisorRun);
    });

  program
    .command("doctor")
    .description(
      "Check local/remote SSH + WordPress; optional rsync dry-run and HTTP probes",
    )
    .argument("[env]", "staging | production (default: both)")
    .option("--rsync", "After WP-CLI check, run rsync pull --dry-run (no DB, no file writes)")
    .option("--http", "Probe remote URL status/redirect chain and verify final host")
    .option(
      "--local-http",
      "Probe local site URL; fail on redirect to wrong localhost port or stale home/siteurl",
    )
    .option("--lifecycle", "Check service manager lock, registry, and shutdown state")
    .option("--filesystem", "Check filesystem ownership profiles and writable paths")
    .option(
      "--local",
      "Localhost only: skip staging/production SSH and DNS (safe for local lab)",
    )
    .action(async (env: string | undefined, opts: { rsync?: boolean; http?: boolean; localHttp?: boolean; lifecycle?: boolean; filesystem?: boolean; local?: boolean }) => {
      const rsync = Boolean(opts.rsync);
      const http = Boolean(opts.http);
      const localHttp = Boolean(opts.localHttp);
      const lifecycle = Boolean(opts.lifecycle);
      const filesystem = Boolean(opts.filesystem);
      const localOnly = Boolean(opts.local);
      const envTrim = env?.trim();
      const parsedEnv =
        envTrim && envTrim.length > 0 ? parseRemoteEnv(envTrim) : undefined;
      const flags = [
        rsync ? " --rsync" : "",
        http ? " --http" : "",
        localHttp ? " --local-http" : "",
        lifecycle ? " --lifecycle" : "",
        filesystem ? " --filesystem" : "",
        localOnly ? " --local" : "",
      ].join("");
      const label = parsedEnv ? `doctor ${parsedEnv}${flags}` : `doctor${flags}`;
      await runWithConfig(label, (loaded) =>
        cmdDoctor(loaded, {
          env: parsedEnv,
          rsyncDryRun: rsync,
          httpCheck: http,
          localHttpCheck: localHttp,
          lifecycleCheck: lifecycle,
          filesystemCheck: filesystem,
          localOnly,
        }),
      );
    });

  program
    .command("fix-permissions")
    .description(
      "LOCAL Docker only: chown bind-mounted wordpress/ for host + www-data (never touches staging/production)",
    )
    .action(async () => {
      await runWithConfig("fix-permissions", cmdFixPermissions);
    });

  program
    .command("fix-runtime-permissions")
    .description(
      "LOCAL Docker only: host:www-data tree + www-data runtime paths (never SSH / staging / production)",
    )
    .action(async () => {
      await runWithConfig("fix-runtime-permissions", cmdFixRuntimeWritePermissions);
    });

  program
    .command("sync-rules")
    .description("Show effective push/pull file exclusion rules for this project")
    .action(async () => {
      await runWithConfig("sync-rules", cmdSyncRules);
    });

  program
    .command("sync-preview")
    .description("Preview file changes for push or pull (rsync dry-run with itemized output)")
    .argument("<direction>", "push | pull")
    .argument("<env>", "staging | production")
    .option("--json", "Print structured JSON (for admin UI)")
    .action(async (direction: string, env: string, opts: { json?: boolean }) => {
      const e = parseRemoteEnv(env);
      const json = Boolean(opts.json);
      await runWithConfig(`sync-preview ${direction} ${e}${json ? " --json" : ""}`, (loaded) =>
        cmdSyncPreview(loaded, direction, e, { json }),
      );
    });

  program
    .command("sync-scan")
    .description("Scan plugins/themes and suggest deployment units (for admin Sync tab)")
    .option("--json", "Print structured JSON")
    .action(async (opts: { json?: boolean }) => {
      const json = Boolean(opts.json);
      await runWithConfig(`sync-scan${json ? " --json" : ""}`, (loaded) =>
        cmdSyncScan(loaded, { json }),
      );
    });

  program
    .command("update")
    .description(
      "Update wp-dev from git (rebuild CLI/admin; does not overwrite wordpress/ site files)",
    )
    .option("--dry-run", "Print planned steps without running them")
    .option("--no-admin", "Skip rebuilding wordpress/admin/ UI")
    .option("--no-restart", "Skip wp-dev down && up after build")
    .option("--skip-pull", "Skip git pull (rebuild only)")
    .option("--preflight", "Run pre-flight checks only (git dirty/ahead/behind)")
    .option("--json", "JSON output (with --preflight or --dry-run)")
    .action(
      async (opts: {
        dryRun?: boolean;
        /** Commander --no-admin sets admin=false */
        admin?: boolean;
        restart?: boolean;
        skipPull?: boolean;
        preflight?: boolean;
        json?: boolean;
      }) => {
        await runWithConfig("update", (loaded) =>
          cmdUpdate(loaded, {
            dryRun: Boolean(opts.dryRun),
            noAdmin: opts.admin === false,
            noRestart: opts.restart === false,
            skipPull: Boolean(opts.skipPull),
            preflightOnly: Boolean(opts.preflight),
            json: Boolean(opts.json),
          }),
        );
      },
    );

  program
    .command("site-update")
    .description("Check or apply WordPress, plugin, and theme updates on the local site")
    .argument("<action>", "check or apply")
    .option("--target <target>", "core, plugin, or theme (apply)")
    .option("--slug <slug>", "plugin or theme slug (apply)")
    .action(async (action: string, opts: { target?: string; slug?: string }) => {
      await runWithConfig(`site-update ${action}`, async (loaded) => {
        if (action === "check") {
          await cmdSiteUpdateCheck(loaded);
          return;
        }
        if (action !== "apply") throw new Error("Use site-update check or site-update apply.");
        const target = opts.target;
        if (target === "core") {
          await cmdSiteUpdateApply(loaded, { target: "core" });
          return;
        }
        if ((target === "plugin" || target === "theme") && opts.slug) {
          await cmdSiteUpdateApply(loaded, { target, slug: opts.slug });
          return;
        }
        throw new Error("Apply needs --target core, or --target plugin|theme and --slug.");
      });
    });

  program
    .command("deploy")
    .description("Deploy one saved repository to Staging or Production. Package updates stay on site-update.")
    .argument("<env>", "staging or production")
    .requiredOption("--target <target>", "core, plugin, or theme")
    .option("--slug <slug>", "plugin or theme slug")
    .option("--url <url>", "GitHub or Bitbucket repository address")
    .option("--branch <branch>", "branch returned by the repository")
    .option("--directory <directory>", "folder inside the repository")
    .option("--sha <sha>", "deploy this commit instead of the branch tip")
    .option("--promote", "deploy the commit recorded from Staging onto Production")
    .option("--dry-run", "print the commit without changing the site")
    .option("--yes", "apply the deploy")
    .action(async (
      envName: string,
      opts: {
        target?: string;
        slug?: string;
        sha?: string;
        url?: string;
        branch?: string;
        directory?: string;
        promote?: boolean;
        dryRun?: boolean;
        yes?: boolean;
      },
    ) => {
      const env = parseRemoteEnv(envName);
      const target = opts.target;
      if (target !== "core" && target !== "plugin" && target !== "theme") {
        throw new Error("Deploy needs --target core, plugin, or theme.");
      }
      if (target !== "core" && !opts.slug) throw new Error("Deploy needs --slug for a plugin or theme.");
      await runWithConfig(`deploy ${env}`, (loaded) =>
        cmdDeployRepo(loaded, env, {
          target,
          slug: opts.slug ?? "",
          sha: opts.sha,
          url: opts.url,
          branch: opts.branch,
          subdirectory: opts.directory,
          promote: opts.promote,
          dryRun: opts.dryRun,
          yes: opts.yes,
        }),
      );
    });

  program
    .command("repo-branches")
    .description("List branches on a GitHub or Bitbucket repository")
    .requiredOption("--url <url>", "repository address")
    .action(async (opts: { url?: string }) => {
      if (!opts.url) throw new Error("Enter the repository address.");
      await runWithConfig("repo-branches", () => cmdRepoBranches(opts.url!));
    });

  program
    .command("quickstart")
    .description("First run helper (Linux, macOS, Windows/WSL2): check tools, start Docker, open setup wizard")
    .action(async () => {
      await runWithConfig("quickstart", cmdQuickstart);
    });

  program
    .command("status")
    .description("Show local stack health, WordPress install state, and recent backups")
    .action(async () => {
      await runWithConfig("status", cmdStatus);
    });

  program
    .command("validate")
    .description("Validate config and Docker prereqs (optional remote SSH check)")
    .option("--remote <env>", "Also verify SSH + wp on staging or production")
    .action(async (opts: { remote?: string }) => {
      const remote =
        opts.remote?.trim() === "staging" || opts.remote?.trim() === "production"
          ? (opts.remote.trim() as RemoteEnvName)
          : undefined;
      const label = remote ? `validate --remote ${remote}` : "validate";
      await runWithConfig(label, (loaded) => cmdValidate(loaded, { remote }));
    });

  const pullCmd = program
    .command("pull")
    .description("Pull database and files from staging or production");

  pullCmd
    .command("theme <env>")
    .description("Pull theme files from staging or production (no database)")
    .option("--dry-run", "Show rsync dry-run only")
    .action(async (env: string, opts: { dryRun?: boolean }) => {
      const e = parseRemoteEnv(env);
      const dry = Boolean(opts.dryRun);
      await runWithConfig(`pull theme ${e}${dry ? " --dry-run" : ""}`, (loaded) =>
        cmdPullTheme(loaded, e, { dryRun: dry }),
      );
    });

  for (const envName of ["staging", "production"] as const) {
    pullCmd
      .command(envName)
      .description(`Pull database and files from ${envName}`)
      .option("--dry-run", "Show rsync dry-run only; skip database steps")
      .option(
        "--no-backup-local",
        "Skip exporting local DB to ~/.wp-dev/backups/<project>/local/ before overwriting it",
      )
      .option("--yes", "Skip interactive confirmation (used by admin runner / CI)")
      .option(
        "--confirm-host <host>",
        "With --yes on staging: must equal staging.host from config",
      )
      .option("--skip-simply-staging-dns", "[deprecated, no-op] DNS setup is no longer automatic")
      .action(
        async (opts: {
          dryRun?: boolean;
          backupLocal?: boolean;
          yes?: boolean;
          confirmHost?: string;
          skipSimplyStagingDns?: boolean;
        }) => {
          if (opts.skipSimplyStagingDns) {
            console.error(
              "Warning: --skip-simply-staging-dns is deprecated (DNS setup is no longer automatic during pull).",
            );
          }
          const dry = Boolean(opts.dryRun);
          const backupLocal = Boolean(opts.backupLocal);
          const yes = Boolean(opts.yes);
          const confirmHost = opts.confirmHost?.trim();
          const label = `pull ${envName}${dry ? " --dry-run" : ""}${backupLocal ? "" : " --no-backup-local"}${yes ? " --yes" : ""}${confirmHost ? ` --confirm-host ${confirmHost}` : ""}`;
          await runWithConfig(label, (loaded) =>
            cmdPull(loaded, envName, {
              dryRun: dry,
              backupLocal,
              yes,
              confirmHost,
            }),
          );
        },
      );
  }

  const pushCmd = program
    .command("push")
    .description("Push to staging or production (full site or theme-only)");

  pushCmd
    .command("theme <env>")
    .description("Push compiled theme files only (no database or uploads)")
    .option("--dry-run", "Show rsync dry-run only")
    .option("--build", "Run theme build (npm run production) before rsync")
    .option("--skip-build-check", "Deploy even if style.css looks like a dev build")
    .option("--yes", "Skip interactive confirmation (used by admin runner / CI)")
    .action(async (env: string, opts: { dryRun?: boolean; build?: boolean; skipBuildCheck?: boolean; yes?: boolean }) => {
      const e = parseRemoteEnv(env);
      const dry = Boolean(opts.dryRun);
      const build = Boolean(opts.build);
      const skipBuildCheck = Boolean(opts.skipBuildCheck);
      const yes = Boolean(opts.yes);
      const label = `push theme ${e}${dry ? " --dry-run" : ""}${build ? " --build" : ""}${skipBuildCheck ? " --skip-build-check" : ""}${yes ? " --yes" : ""}`;
      await runWithConfig(label, (loaded) =>
        cmdPushTheme(loaded, e, { dryRun: dry, build, skipBuildCheck, yes }),
      );
    });

  for (const envName of ["staging", "production"] as const) {
    pushCmd
      .command(envName)
      .description(`Push local database and files to ${envName} (full site — overwrites remote DB)`)
      .option("--dry-run", "Show rsync dry-run only; skip database steps")
      .option("--yes", "Skip interactive confirmation (used by admin runner / CI)")
      .option(
        "--confirm-host <host>",
        "With --yes on staging: must equal staging.host from config",
      )
      .action(async (opts: { dryRun?: boolean; yes?: boolean; confirmHost?: string }) => {
        const dry = Boolean(opts.dryRun);
        const yes = Boolean(opts.yes);
        const confirmHost = opts.confirmHost?.trim();
        await runWithConfig(
          `push ${envName}${dry ? " --dry-run" : ""}${yes ? " --yes" : ""}${confirmHost ? ` --confirm-host ${confirmHost}` : ""}`,
          (loaded) => cmdPush(loaded, envName, { dryRun: dry, yes, confirmHost }),
        );
      });
  }

  const themeCmd = program
    .command("theme")
    .description("Theme build and deploy helpers (files only — no database)");

  themeCmd
    .command("build")
    .description("Run npm run production in the configured theme source tree")
    .option("--skip-install", "Skip npm ci before build")
    .action(async (opts: { skipInstall?: boolean }) => {
      await runWithConfig(
        `theme build${opts.skipInstall ? " --skip-install" : ""}`,
        (loaded) => cmdThemeBuild(loaded, { skipInstall: Boolean(opts.skipInstall) }),
      );
    });

  themeCmd
    .command("push <env>")
    .description("Alias for `wp-dev push theme <env>`")
    .option("--dry-run", "Show rsync dry-run only")
    .option("--build", "Run theme build before rsync")
    .option("--skip-build-check", "Deploy even if style.css looks like a dev build")
    .option("--yes", "Skip interactive confirmation (used by admin runner / CI)")
    .action(async (env: string, opts: { dryRun?: boolean; build?: boolean; skipBuildCheck?: boolean; yes?: boolean }) => {
      const e = parseRemoteEnv(env);
      const dry = Boolean(opts.dryRun);
      const build = Boolean(opts.build);
      const skipBuildCheck = Boolean(opts.skipBuildCheck);
      const yes = Boolean(opts.yes);
      await runWithConfig(`theme push ${e}`, (loaded) =>
        cmdPushTheme(loaded, e, { dryRun: dry, build, skipBuildCheck, yes }),
      );
    });

  themeCmd
    .command("pull <env>")
    .description("Alias for `wp-dev pull theme <env>`")
    .option("--dry-run", "Show rsync dry-run only")
    .action(async (env: string, opts: { dryRun?: boolean }) => {
      const e = parseRemoteEnv(env);
      await runWithConfig(`theme pull ${e}`, (loaded) =>
        cmdPullTheme(loaded, e, { dryRun: Boolean(opts.dryRun) }),
      );
    });

  program
    .command("backup")
    .description(
      "Export database, content (DB + wp-content), or complete install (DB + WordPress tree) to ~/.wp-dev/backups/<project>/<env>/",
    )
    .argument("<env>", "local | staging | production")
    .option("--files", "Content archive: DB + wp-content as .tar.gz")
    .option(
      "--complete",
      "Complete install archive: DB + entire WordPress tree (excludes wp-config.php) for update rollback",
    )
    .action(async (env: string, opts: { files?: boolean; complete?: boolean }) => {
      const t = parseBackupTarget(env);
      if (opts.files && opts.complete) {
        throw new Error("Use either --files or --complete, not both");
      }
      const flag = opts.complete ? " --complete" : opts.files ? " --files" : "";
      await runWithConfig(`backup ${t}${flag}`, (loaded) =>
        cmdBackup(loaded, t, {
          files: Boolean(opts.files),
          complete: Boolean(opts.complete),
        }),
      );
    });

  program
    .command("setup-from-backup")
    .description(
      "Start this project's local site on its own port and load a backup archive (db.sql + wp-content or site)",
    )
    .argument("<file>", "Path to a .tar.gz with db.sql and wp-content/ or site/")
    .action(async (file: string) => {
      await runWithConfig("setup-from-backup", (loaded) => cmdSetupFromBackup(loaded, file));
    });

  program
    .command("companion")
    .description("Loopback beacon that advertises each running project's real WordPress URL")
    .command("serve")
    .action(async () => {
      const server = await startCompanionBeacon();
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : COMPANION_BEACON_PORT;
      console.error(`Companion beacon listening on 127.0.0.1:${port}`);
    });

  program
    .command("restore")
    .description(
      "Import a .sql or .tar.gz backup (DB, content, or complete install; overwrites target)",
    )
    .argument("<env>", "local | staging | production")
    .argument("<file>", "Path to .sql or .tar.gz backup under ~/.wp-dev/backups/<project>/<env>/")
    .option("--yes", "Skip interactive production confirmation prompt")
    .option(
      "--confirm-host <host>",
      "With --yes on staging: must equal staging.host from config",
    )
    .action(async (env: string, file: string, opts: { yes?: boolean; confirmHost?: string }) => {
      const t = parseRestoreTarget(env);
      await runWithConfig(`restore ${t}`, (loaded) =>
        cmdRestore(loaded, t, file, {
          yes: Boolean(opts.yes),
          confirmHost: opts.confirmHost?.trim(),
        }),
      );
    });

  const importCmd = program
    .command("import")
    .description("Content Recovery Workspace at /import/ (ingest, build, push)");

  importCmd
    .command("build")
    .description("Build React SPA + copy API to wordpress/import/")
    .action(async () => {
      await runWithConfig("import build", cmdImportBuild);
    });

  importCmd
    .command("ingest")
    .description("Import knowledge-base JSON into SQLite repository")
    .action(async () => {
      await runWithConfig("import ingest", cmdImportIngest);
    });

  importCmd
    .command("push")
    .description("Deploy wordpress/import/ and storage to staging or production")
    .argument("<env>", "staging | production")
    .option("--dry-run", "Show rsync dry-run only")
    .action(async (env: string, opts: { dryRun?: boolean }) => {
      const e = parseRemoteEnv(env);
      await runWithConfig(`import push ${e}${opts.dryRun ? " --dry-run" : ""}`, (loaded) =>
        cmdImportPush(loaded, e, { dryRun: Boolean(opts.dryRun) }),
      );
    });

  program
    .command("logs")
    .description("Print path to wp-dev.log and the last N lines (project logs/)")
    .option("-n, --lines <n>", "number of lines from end of file", "100")
    .action(async (opts: { lines?: string }) => {
      const n = Math.min(5000, Math.max(1, parseInt(String(opts.lines), 10) || 100));
      await runWithConfig(`logs --lines ${n}`, async (loaded) => {
        cmdLogs(loaded, n);
      });
    });

  await program.parseAsync(process.argv);
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  try {
    const loaded = loadConfig();
    initLogger(loaded.configDir);
    logError(`fatal: ${msg}`);
  } catch {
    /* no config — cannot write log file */
  }
  console.error(msg);
  process.exitCode = process.exitCode && process.exitCode !== 0 ? process.exitCode : 1;
});

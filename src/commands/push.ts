import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { LoadedConfig } from "../config/load.js";
import { resolveFromConfigDir } from "../config/load.js";
import { getRemoteEnv, type RemoteEnvName } from "../config/schema.js";
import { connectSsh } from "../services/ssh.js";
import { rsyncPush } from "../services/rsync.js";
import {
  assertLocalWpInstalled,
  assertNotInTerminalContainerWithoutDocker,
  assertRemoteWpInstalled,
  resolveRemoteWpPath,
  wpLocalDbExportToFile,
  assertTablePrefixesCompatible,
  wpLocalGetTablePrefix,
  wpRemoteBootstrapConfigFromRemoteDb,
  wpRemoteDbExport,
  wpRemoteForceSiteUrls,
  wpRemoteDbImport,
  wpRemoteGetTablePrefix,
  wpRemoteSearchReplace,
} from "../services/wpcli.js";
import {
  chownBackupArtifact,
  ensureBackupDir,
  timestampedDbName,
} from "../services/backup.js";
import { confirmRemoteTarget } from "../utils/confirm.js";
import { assertValidSqlDumpFile } from "../utils/sql-dump-validate.js";
import { assertRemoteConfigured } from "../utils/remote-placeholder.js";
import { assertRemotePathSafe } from "../services/remote-path-safety.js";
import {
  DISK_NEED,
  assertLocalFreeSpace,
  assertRemoteFreeSpace,
} from "../utils/disk-space.js";
import { logInfo } from "../utils/logger.js";
import { getUrlVariants } from "../utils/url-variants.js";
import { verifyRemoteSiteUrls } from "../utils/sync-verify.js";
import { pushExcludePatterns } from "../services/sync-excludes.js";
import { assertHostSyncTools } from "../utils/host-prereq.js";
import { acquireSyncLock, releaseSyncLock } from "@wpdev/sync-engine";
import { holdServer } from "../services/server-guard.js";
import { posixShellQuote, remoteRmFile, remoteRmRf } from "../utils/shell-quote.js";
import {
  buildRemoteWpDevAdminProbeCommand,
  remoteLooksLikeWpDevAdmin,
  remoteWpDevAdminDir,
} from "../utils/remote-admin-purge.js";

export type PushOptions = {
  dryRun: boolean;
  /** Skip interactive SSH-host / production confirmation (browser runner, CI). */
  yes?: boolean;
  /** Required with --yes for staging: must equal staging.host */
  confirmHost?: string;
};

/**
 * wp-dev admin must never remain on staging/production (local dev tool only).
 * Only deletes remote …/admin when api.php contains the wp-dev marker — never a
 * customer's own /admin application.
 */
async function purgeRemoteWpDevAdmin(
  ssh: {
    exec: (
      command: string,
    ) => Promise<{ code: number | null; stdout?: string; stderr?: string }>;
  },
  remoteWpPath: string,
): Promise<void> {
  const adminDir = remoteWpDevAdminDir(remoteWpPath);
  const probe = await ssh.exec(buildRemoteWpDevAdminProbeCommand(adminDir));
  if (!remoteLooksLikeWpDevAdmin(probe.stdout ?? "")) {
    logInfo(`push: skip remote admin purge (no wp-dev admin marker at ${adminDir})`);
    return;
  }
  logInfo(`push: remove remote wp-dev admin at ${adminDir}`);
  const result = await ssh.exec(remoteRmRf(adminDir));
  if (result.code !== 0 && result.code != null) {
    throw new Error(
      `Failed to remove remote wp-dev admin at ${adminDir} (exit ${result.code}). Remove it manually before relying on this push.`,
    );
  }
}

async function sanitizeRemoteGeneratedAssetUrls(
  sshExec: (command: string) => Promise<{ code: number | null; stderr: string; stdout: string }>,
  wpPath: string,
  fromUrl: string,
  toUrl: string,
): Promise<void> {
  // POSIX /bin/sh only — remotes often use dash/ash (no process substitution, no read -d).
  // Count via tempfile so the pipe's while-subshell can still report changes.
  const cmd = [
    `ROOT_PATH=${posixShellQuote(wpPath)}`,
    `FROM_URL=${posixShellQuote(fromUrl)}`,
    `TO_URL=${posixShellQuote(toUrl)}`,
    'countfile="${TMPDIR:-/tmp}/wpdev-asset-sanitize.$$"',
    ': > "$countfile"',
    'for d in "$ROOT_PATH/wp-content/uploads/elementor/css" "$ROOT_PATH/wp-content/cache"; do [ -d "$d" ] || continue; find "$d" -type f \\( -name \'*.css\' -o -name \'*.js\' -o -name \'*.json\' -o -name \'*.txt\' -o -name \'*.html\' -o -name \'*.xml\' -o -name \'*.map\' \\) -exec grep -lF "$FROM_URL" {} + 2>/dev/null | while IFS= read -r f; do [ -n "$f" ] || continue; tmp="$f.wpdevtmp"; awk -v from="$FROM_URL" -v to="$TO_URL" \'BEGIN { if (from == "") exit 1 } { out=""; rest=$0; while ((i = index(rest, from)) > 0) { out = out substr(rest, 1, i - 1) to; rest = substr(rest, i + length(from)) } print out rest }\' "$f" > "$tmp" && mv "$tmp" "$f" && echo x >> "$countfile"; done; done',
    'changed=$(wc -l < "$countfile" | tr -d "[:space:]")',
    'rm -f "$countfile"',
    'echo "asset-url-sanitize changed_files=$changed"',
  ].join("; ");
  const r = await sshExec(cmd);
  if (r.code !== 0) {
    throw new Error(`Remote asset URL sanitize failed: ${r.stderr || r.stdout}`);
  }
}

export async function cmdPush(
  loaded: LoadedConfig,
  env: RemoteEnvName,
  options: PushOptions,
): Promise<void> {
  const { config, configDir } = loaded;
  const remote = getRemoteEnv(config, env);
  assertRemoteConfigured(env, remote.host);
  const localWpRoot = resolveFromConfigDir(configDir, config.local.wpRoot);

  if (!options.dryRun) {
    const ok = await confirmRemoteTarget(env, remote, "push", {
      yes: Boolean(options.yes) || process.env.WPDEV_ASSUME_YES === "1",
      confirmHost: options.confirmHost,
    });
    if (!ok) {
      logInfo(`push ${env}: user aborted at confirmation`);
      console.error("Aborted.");
      process.exitCode = 1;
      return;
    }
  }

  if (options.dryRun) {
    logInfo(`push ${env} dry-run: rsync only`);
    console.error(
      "[dry-run] Would: backup remote DB, rsync push, export local DB, import on remote, search-replace URLs.",
    );
    const sshDry = await connectSsh(remote);
    let dryPath = remote.path;
    try {
      await assertRemotePathSafe(sshDry, remote.path, env, {
        allowMissingWpConfig: env === "staging",
      });
      const found = await resolveRemoteWpPath(sshDry, remote.path);
      if (found.installed && found.path) dryPath = found.path;
    } finally {
      sshDry.dispose();
    }
    await rsyncPush(remote, localWpRoot, {
      dryRun: true,
      excludes: pushExcludePatterns(configDir, config, localWpRoot),
      remotePath: dryPath,
    });
    return;
  }

  assertHostSyncTools();
  assertNotInTerminalContainerWithoutDocker();

  const syncLock = acquireSyncLock(config.project, `push:${env}`);
  try {
  await assertLocalWpInstalled(configDir, config);
  // staging.db is only required when bootstrapping a fresh remote (see below).
  // Already-installed staging can push with SSH alone.
  if (env === "staging" && remote.db) {
    const prodDb = config.production.db;
    if (
      prodDb &&
      remote.db.host.trim() === prodDb.host.trim() &&
      remote.db.name.trim() === prodDb.name.trim()
    ) {
      throw new Error(
        "staging.db must be separate from production.db (different DB host/name) to avoid overwriting production data.",
      );
    }
  }

  logInfo(`push ${env}: connect ssh ${remote.user}@${remote.host}`);
  let ssh = await connectSsh(remote);
  let prePushBackup = "";
  let bootstrappedFreshRemote = false;
  let wpPath = remote.path;
  let guard: Awaited<ReturnType<typeof holdServer>> | null = null;
  let pushOk = false;
  try {
    assertLocalFreeSpace(tmpdir(), DISK_NEED.dbBackupLocal, `push ${env}`);
    await assertRemoteFreeSpace(ssh, "/tmp", DISK_NEED.dbBackupRemoteTmp, `push ${env}`);
    let remoteWp = await resolveRemoteWpPath(ssh, remote.path);
    const shouldBootstrapStaging = env === "staging" && !remoteWp.installed;
    await assertRemotePathSafe(ssh, remote.path, env, {
      allowMissingWpConfig: shouldBootstrapStaging,
    });
    guard = await holdServer({
      remote,
      configDir,
      project: config.project,
      env,
      wpPath: remoteWp.path ?? remote.path,
      op: "push",
      write: true,
      ssh,
    });
    if (!remoteWp.installed && !shouldBootstrapStaging) {
      await assertRemoteWpInstalled(ssh, remote.path);
    }
    if (shouldBootstrapStaging) {
      logInfo(`push ${env}: remote WP not installed yet — bootstrap files only`);
      ssh.dispose();
      await rsyncPush(remote, localWpRoot, {
        dryRun: false,
        excludes: pushExcludePatterns(configDir, config, localWpRoot),
        remotePath: remote.path,
      });
      ssh = await connectSsh(remote);
      await purgeRemoteWpDevAdmin(ssh, remote.path);
      if (!remote.db) {
        pushOk = true;
        console.error(
          `Seeded files to ${env}, but remote WordPress is not installed at ${remote.path} yet.\n` +
            `Add "${env}.db" settings in wp-dev.config.json so wp-dev can create remote wp-config.php automatically,\n` +
            `or finish installer at ${remote.url}/wp-admin/install.php, then run:\n` +
            `  npm run wp-dev -- push ${env}`,
        );
        return;
      }
      const localPrefix = await wpLocalGetTablePrefix(configDir, config);
      logInfo(`push ${env}: bootstrap remote wp-config.php from ${env}.db settings`);
      const bootPath = await wpRemoteBootstrapConfigFromRemoteDb(
        ssh,
        remote.path,
        remote,
        localPrefix,
      );
      remoteWp = { installed: true, path: bootPath };
      bootstrappedFreshRemote = true;
      logInfo(`push ${env}: bootstrap config created at ${bootPath}; proceeding with DB import`);
    }
    wpPath = remoteWp.path ?? remote.path;
    if (wpPath !== remote.path) {
      logInfo(`push ${env}: using remote wp path ${wpPath} (configured: ${remote.path})`);
    }

    if (!bootstrappedFreshRemote) {
      const backupDir = ensureBackupDir(config.project, env);
      const preName = timestampedDbName();
      prePushBackup = join(backupDir, `pre-push-${preName}`);
      const remotePreDump = `/tmp/wp-dev-pre-push-${Date.now()}.sql`;
      logInfo(`push ${env}: remote pre-push db backup -> ${prePushBackup}`);
      try {
        await wpRemoteDbExport(ssh, wpPath, remotePreDump);
        await ssh.getFile(remotePreDump, prePushBackup);
        chownBackupArtifact(prePushBackup, configDir);
        assertValidSqlDumpFile(prePushBackup, "Pre-push backup");
      } finally {
        try {
          await ssh.exec(remoteRmFile(remotePreDump));
        } catch {
          /* best-effort */
        }
      }
    } else {
      logInfo(`push ${env}: bootstrap mode — skipping pre-push remote DB backup`);
    }

    // Release control SSH before long rsync (separate OpenSSH process).
    ssh.dispose();

    logInfo(`push ${env}: rsync files -> remote (${wpPath})`);
    let dbImportStarted = false;
    try {
      await rsyncPush(remote, localWpRoot, {
        dryRun: false,
        excludes: pushExcludePatterns(configDir, config, localWpRoot),
        remotePath: wpPath,
      });
      ssh = await connectSsh(remote);
      await purgeRemoteWpDevAdmin(ssh, wpPath);

      if (!bootstrappedFreshRemote) {
        const localPrefix = await wpLocalGetTablePrefix(configDir, config);
        const remotePrefix = await wpRemoteGetTablePrefix(ssh, wpPath);
        assertTablePrefixesCompatible(localPrefix, remotePrefix, `push ${env}`);
      }

      const tmpDir = mkdtempSync(join(tmpdir(), "wp-dev-push-"));
      const localDump = join(tmpDir, "local.sql");
      const remoteImport = `/tmp/wp-dev-push-import-${Date.now()}.sql`;
      try {
        logInfo(`push ${env}: export local db, import on remote`);
        await wpLocalDbExportToFile(configDir, config, localDump);
        await ssh.putFile(localDump, remoteImport);
        dbImportStarted = true;
        await wpRemoteDbImport(ssh, wpPath, remoteImport);
        await ssh.exec(remoteRmFile(remoteImport));
        const localCandidates = getUrlVariants(config.local.url).filter(
          (candidate) => candidate !== remote.url,
        );
        for (const fromUrl of localCandidates) {
          logInfo(`push ${env}: search-replace ${fromUrl} -> ${remote.url}`);
          await wpRemoteSearchReplace(ssh, wpPath, fromUrl, remote.url);
          logInfo(`push ${env}: sanitize generated asset files ${fromUrl} -> ${remote.url}`);
          await sanitizeRemoteGeneratedAssetUrls(
            (command) => ssh.exec(command),
            wpPath,
            fromUrl,
            remote.url,
          );
        }
        if (env === "staging" && config.production.url !== remote.url) {
          const productionCandidates = getUrlVariants(config.production.url).filter(
            (candidate) => candidate !== remote.url,
          );
          for (const fromUrl of productionCandidates) {
            logInfo(`push ${env}: search-replace ${fromUrl} -> ${remote.url}`);
            await wpRemoteSearchReplace(ssh, wpPath, fromUrl, remote.url);
            logInfo(`push ${env}: sanitize generated asset files ${fromUrl} -> ${remote.url}`);
            await sanitizeRemoteGeneratedAssetUrls(
              (command) => ssh.exec(command),
              wpPath,
              fromUrl,
              remote.url,
            );
          }
        }
        logInfo(`push ${env}: force option home/siteurl -> ${remote.url}`);
        await wpRemoteForceSiteUrls(ssh, wpPath, remote.url);
        await ssh.exec(
          `cd ${posixShellQuote(wpPath)} && wp cache flush --allow-root || true && wp elementor flush_css --allow-root || true`,
        );
        const urlCheck = await verifyRemoteSiteUrls(ssh, wpPath, remote.url);
        if (!urlCheck.ok) {
          throw new Error(
            `Post-sync URL verification failed: home=${urlCheck.home ?? "?"} siteurl=${urlCheck.siteurl ?? "?"} expected=${urlCheck.expected}`,
          );
        }
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    } catch (syncErr) {
      if (prePushBackup && !bootstrappedFreshRemote && dbImportStarted) {
        logInfo(`push ${env}: sync failed — rolling back remote DB from ${prePushBackup}`);
        try {
          ssh.dispose();
          ssh = await connectSsh(remote);
          const remoteRollback = `/tmp/wp-dev-push-rollback-${Date.now()}.sql`;
          await ssh.putFile(prePushBackup, remoteRollback);
          await wpRemoteDbImport(ssh, wpPath, remoteRollback);
          await ssh.exec(remoteRmFile(remoteRollback));
          console.error(
            `Rolled back remote DB from pre-push backup: ${prePushBackup}\n` +
              "Remote files may still differ — re-run push or restore from a full backup.",
          );
        } catch (rollbackErr) {
          const rb = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
          console.error(
            `Warning: could not roll back remote DB (${rb}). Pre-push backup kept at: ${prePushBackup}`,
          );
        }
      }
      throw syncErr;
    }
    pushOk = true;
  } finally {
    ssh.dispose();
    if (guard) {
      try {
        await guard.complete(pushOk ? "wrote" : "drop");
      } catch (guardErr) {
        logInfo(
          `push ${env}: server-guard cleanup failed: ${guardErr instanceof Error ? guardErr.message : String(guardErr)}`,
        );
      }
    }
  }

  if (prePushBackup) {
    console.error(`Push to ${env} complete. Remote pre-push DB backup: ${prePushBackup}`);
  } else {
    console.error(`Push to ${env} complete.`);
  }
  } finally {
    releaseSyncLock(syncLock);
  }
}

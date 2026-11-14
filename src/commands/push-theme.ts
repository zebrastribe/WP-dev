import type { LoadedConfig } from "../config/load.js";
import { getRemoteEnv, type RemoteEnvName } from "../config/schema.js";
import { connectSsh } from "../services/ssh.js";
import { rsyncPushToPath } from "../services/rsync.js";
import { SAFE_SYNC_EXCLUDES } from "../services/sync-excludes.js";
import {
  checkThemeBuildArtifacts,
  remoteThemePath,
  resolveThemePaths,
  themeHasProductionScript,
} from "../services/theme-path.js";
import { resolveRemoteWpPath } from "../services/wpcli.js";
import { assertRemotePathSafe } from "../services/remote-path-safety.js";
import { confirmProduction } from "../utils/confirm.js";
import { assertRemoteConfigured } from "../utils/remote-placeholder.js";
import { logInfo } from "../utils/logger.js";
import { holdServer } from "../services/server-guard.js";
import { acquireSyncLock, releaseSyncLock } from "@wpdev/sync-engine";
import { cmdThemeBuild } from "./theme-build.js";

export type PushThemeOptions = {
  dryRun: boolean;
  build: boolean;
  skipBuildCheck: boolean;
  /** Skip production confirmation (admin runner / CI). */
  yes?: boolean;
};

export async function cmdPushTheme(
  loaded: LoadedConfig,
  env: RemoteEnvName,
  options: PushThemeOptions,
): Promise<void> {
  const remote = getRemoteEnv(loaded.config, env);
  assertRemoteConfigured(env, remote.host);
  const { deployDir, slug, themeSourcePath } = resolveThemePaths(loaded);
  const builds = themeHasProductionScript(themeSourcePath);

  if (env === "production" && !options.dryRun) {
    const skipConfirm =
      Boolean(options.yes) || process.env.WPDEV_ASSUME_YES === "1";
    if (!skipConfirm) {
      if (!process.stdin.isTTY) {
        throw new Error(
          "Production theme push requires --yes when run non-interactively (admin / CI).",
        );
      }
      const ok = await confirmProduction(
        `You are about to push THEME FILES ONLY to PRODUCTION (${slug}).\n` +
          "The remote database and uploads will NOT be changed.",
      );
      if (!ok) {
        logInfo("push theme production: user aborted");
        console.error("Aborted.");
        process.exitCode = 1;
        return;
      }
    }
  }

  // Build before dry-run too so Preview matches the tree Start will push.
  // Themes without an npm production script are copied as they are.
  if (options.build && builds) {
    await cmdThemeBuild(loaded, { quiet: true });
  } else if (!options.skipBuildCheck && !options.dryRun && builds) {
    const check = checkThemeBuildArtifacts(deployDir);
    if (!check.ok) {
      console.error(check.issues.join("\n"));
      console.error(
        "\nRun with --build to compile first, or --skip-build-check to deploy anyway.",
      );
      throw new Error("Theme build check failed");
    }
  }

  if (options.dryRun) {
    logInfo(`push theme ${env} dry-run: rsync only (no database)`);
    console.error(
      `[dry-run] Would rsync ${deployDir} → remote wp-content/themes/${slug}/ (no DB changes).`,
    );
  }

  logInfo(`push theme ${env}: connect ssh ${remote.user}@${remote.host}`);
  const syncLock = options.dryRun ? null : acquireSyncLock(loaded.config.project, `push-theme:${env}`);
  try {
  const ssh = await connectSsh(remote);
  try {
    await assertRemotePathSafe(ssh, remote.path, env);
    const remoteWp = await resolveRemoteWpPath(ssh, remote.path);
    if (!remoteWp.installed || !remoteWp.path) {
      throw new Error(
        `Remote WordPress not found at ${remote.path}. Install WordPress before pushing a theme.`,
      );
    }

    const target = remoteThemePath(remoteWp.path, slug);
    const guard = options.dryRun
      ? null
      : await holdServer({
          remote,
          configDir: loaded.configDir,
          project: loaded.config.project,
          env,
          wpPath: remoteWp.path,
          op: "push",
          write: true,
          ssh,
        });
    logInfo(`push theme ${env}: rsync ${deployDir} → ${target}`);
    // Dispose control SSH before host rsync (idle node-ssh must not crash mid-transfer).
    ssh.dispose();

    let themeOk = false;
    try {
      await rsyncPushToPath(remote, deployDir, target, {
        dryRun: options.dryRun,
        excludes: [...SAFE_SYNC_EXCLUDES, "node_modules", "**/node_modules"],
      });
      themeOk = !options.dryRun;
    } finally {
      if (guard) await guard.complete(themeOk ? "wrote" : "drop");
    }

    if (!options.dryRun) {
      console.error(
        `\nTheme "${slug}" pushed to ${env} (files only — database unchanged).\n` +
          `Verify at ${remote.url} and clear host cache if needed.`,
      );
    }
  } finally {
    ssh.dispose();
  }
  } finally {
    if (syncLock) releaseSyncLock(syncLock);
  }
}

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/services/ssh.js", () => ({
  connectSsh: vi.fn(async () => {
    throw new Error("SSH was opened");
  }),
}));

import { loadConfig } from "../src/config/load.js";
import { cmdBackup } from "../src/commands/backup.js";
import { cmdStagingHttpAuth } from "../src/commands/staging-http-auth.js";
import { cmdPullTheme } from "../src/commands/pull-theme.js";
import { cmdPushTheme } from "../src/commands/push-theme.js";
import { cmdRestore } from "../src/commands/restore.js";
import { connectSsh } from "../src/services/ssh.js";
import { createWordPressFixture, minimalWpDevConfig } from "./helpers/fixtures.js";

const sshMock = vi.mocked(connectSsh);
const cleanups: Array<() => void> = [];

afterEach(() => {
  sshMock.mockClear();
  while (cleanups.length) cleanups.pop()?.();
});

function project(host: string) {
  const configDir = mkdtempSync(join(tmpdir(), "wpdev-placeholder-"));
  createWordPressFixture(configDir);
  const base = minimalWpDevConfig();
  const slug = host.replace(/[^a-z0-9]/gi, "").slice(0, 24);
  const cfg = minimalWpDevConfig({
    project: `ph-${slug}`,
    local: {
      ...base.local,
      themePath: "wordpress/wp-content/themes/agency-starter",
    },
    staging: {
      host,
      user: "deploy",
      path: "/var/www/html",
      url: `https://${host}`,
    },
  });
  writeFileSync(join(configDir, "wp-dev.config.json"), JSON.stringify(cfg, null, 2));
  const backupDir = join(homedir(), ".wp-dev", "backups", cfg.project);
  cleanups.push(() => {
    rmSync(configDir, { recursive: true, force: true });
    rmSync(backupDir, { recursive: true, force: true });
  });
  return loadConfig(configDir);
}

describe("placeholder remote hosts", () => {
  it("does not open SSH when staging password is turned off on the template host", async () => {
    const loaded = project("staging.example.invalid");
    await cmdStagingHttpAuth(loaded, "disable");
    expect(sshMock).not.toHaveBeenCalled();
    await expect(cmdStagingHttpAuth(loaded, "enable")).rejects.toThrow(/Staging is not set up yet/);
    expect(sshMock).not.toHaveBeenCalled();
  });

  it("refuses backup before opening SSH", async () => {
    const loaded = project("staging.example.invalid");
    await expect(cmdBackup(loaded, "staging")).rejects.toThrow(/Staging is not set up yet/);
    expect(sshMock).not.toHaveBeenCalled();
  });

  it("refuses restore before opening SSH", async () => {
    const loaded = project("staging.example.invalid");
    const backupDir = join(homedir(), ".wp-dev", "backups", loaded.config.project, "staging");
    mkdirSync(backupDir, { recursive: true });
    const file = join(backupDir, "probe.sql");
    writeFileSync(file, "SELECT 1;\n");
    await expect(
      cmdRestore(loaded, "staging", file, {
        yes: true,
        confirmHost: "staging.example.invalid",
      }),
    ).rejects.toThrow(/Staging is not set up yet/);
    expect(sshMock).not.toHaveBeenCalled();
  });

  it("refuses theme push before opening SSH", async () => {
    const loaded = project("staging.example.invalid");
    await expect(
      cmdPushTheme(loaded, "staging", {
        dryRun: true,
        build: false,
        skipBuildCheck: true,
        yes: true,
      }),
    ).rejects.toThrow(/Staging is not set up yet/);
    expect(sshMock).not.toHaveBeenCalled();
  });

  it("refuses theme pull before opening SSH", async () => {
    const loaded = project("staging.example.invalid");
    await expect(cmdPullTheme(loaded, "staging", { dryRun: true })).rejects.toThrow(
      /Staging is not set up yet/,
    );
    expect(sshMock).not.toHaveBeenCalled();
  });

  it("still opens SSH for a real staging host", async () => {
    const loaded = project("staging.example.com");
    await expect(cmdBackup(loaded, "staging")).rejects.toThrow(/SSH was opened/);
    expect(sshMock).toHaveBeenCalled();
  });
});

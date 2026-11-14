import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RemoteEnvConfig } from "../src/config/schema.js";

vi.mock("../src/services/ssh.js", () => ({
  connectSsh: vi.fn(async () => ({
    async exec(command: string) {
      try {
        return { code: 0, stderr: "", stdout: execFileSync("sh", ["-c", command], { encoding: "utf8" }) };
      } catch (error) {
        const failed = error as { status?: number; stdout?: string };
        return { code: failed.status ?? 1, stderr: "", stdout: failed.stdout ?? "" };
      }
    },
    dispose() {},
    getFile: async () => undefined,
    putFile: async () => undefined,
  })),
}));

import { holdServer, rememberedGeneration } from "../src/services/server-guard.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function world() {
  const root = mkdtempSync(join(tmpdir(), "wpdev-local-guard-"));
  dirs.push(root);
  const wpPath = join(root, "public_html");
  const configDir = join(root, "project");
  const remote = { host: "staging.test" } as RemoteEnvConfig;
  return { root, wpPath, configDir, remote };
}

describe("local server guard", () => {
  it("records the generation a pull copied and advances it after a push", async () => {
    const { wpPath, configDir, remote } = world();
    const pull = await holdServer({
      remote,
      configDir,
      project: "local-evi",
      env: "staging",
      wpPath,
      op: "pull",
      write: false,
    });
    await pull.complete("copied");
    expect(rememberedGeneration(configDir, remote.host, wpPath)).toBe(0);

    const push = await holdServer({
      remote,
      configDir,
      project: "local-evi",
      env: "staging",
      wpPath,
      op: "push",
      write: true,
    });
    await push.complete("wrote");
    expect(rememberedGeneration(configDir, remote.host, wpPath)).toBe(1);
    await push.complete("wrote");
    expect(rememberedGeneration(configDir, remote.host, wpPath)).toBe(1);
  });

  it("stops a push when the server changed and leaves the lock free", async () => {
    const { root, wpPath, configDir, remote } = world();
    const pull = await holdServer({
      remote,
      configDir,
      project: "local-evi",
      env: "production",
      wpPath,
      op: "pull",
      write: false,
    });
    await pull.complete("copied");
    writeFileSync(join(root, ".wp-dev-guard", "public_html", "generation"), "7\n");
    await expect(
      holdServer({
        remote,
        configDir,
        project: "local-evi",
        env: "production",
        wpPath,
        op: "push",
        write: true,
      }),
    ).rejects.toThrow("Production changed after the last pull. Pull before you push.");
    const again = await holdServer({
      remote,
      configDir,
      project: "local-evi",
      env: "production",
      wpPath,
      op: "pull",
      write: false,
    });
    await again.complete("drop");
  });

  it("tells the second writer who holds the server", async () => {
    const { wpPath, configDir, remote } = world();
    const held = await holdServer({
      remote,
      configDir,
      project: "Local Evi!",
      env: "staging",
      wpPath,
      op: "restore",
      write: true,
    });
    await expect(
      holdServer({
        remote,
        configDir,
        project: "other",
        env: "staging",
        wpPath,
        op: "push",
        write: true,
      }),
    ).rejects.toThrow(/Staging is in use by local:Local-Evi \(restore\)/);
    await held.complete("drop");
    expect(rememberedGeneration(configDir, remote.host, wpPath)).toBeNull();
  });
});

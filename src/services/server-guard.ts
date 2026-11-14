import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildRemoteGuardScript,
  guardAllowsWrite,
  guardBusyMessage,
  guardChangedMessage,
  guardTargetKey,
  parseGuardResult,
} from "@wpdev/sync-engine";
import type { RemoteEnvConfig, RemoteEnvName } from "../config/schema.js";
import { connectSsh, type SshSession } from "./ssh.js";

const FILE = "remote-generation.json";

function holderFor(project: string): string {
  const clean = project.replace(/[^A-Za-z0-9._:-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return `local:${clean || "site"}`;
}

function label(env: RemoteEnvName): string {
  return env === "production" ? "Production" : "Staging";
}

function readMap(configDir: string): Record<string, number> {
  try {
    const parsed = JSON.parse(readFileSync(join(configDir, ".wp-dev", FILE), "utf8")) as Record<string, unknown>;
    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "number" && Number.isInteger(value) && value >= 0) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function writeMap(configDir: string, map: Record<string, number>): void {
  const dir = join(configDir, ".wp-dev");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, FILE), `${JSON.stringify(map, null, 2)}\n`, { mode: 0o600 });
}

export function rememberedGeneration(configDir: string, host: string, wpPath: string): number | null {
  const value = readMap(configDir)[guardTargetKey(host, wpPath)];
  return value === undefined ? null : value;
}

export function rememberGeneration(configDir: string, host: string, wpPath: string, generation: number): void {
  const map = readMap(configDir);
  map[guardTargetKey(host, wpPath)] = generation;
  writeMap(configDir, map);
}

async function execGuard(
  ssh: SshSession,
  action: "acquire" | "release" | "bump",
  wpPath: string,
  holder: string,
  op: string,
  token: string,
) {
  const ran = await ssh.exec(buildRemoteGuardScript({ action, wpPath, holder, op, token }));
  return parseGuardResult(ran.stdout, ran.code);
}

/**
 * Hold the server lock around a push, pull, restore, or deploy.
 * `complete("wrote")` records a new generation after a write.
 * `complete("copied")` records the generation that was copied.
 * `complete("drop")` releases the lock.
 */
export async function holdServer(input: {
  remote: RemoteEnvConfig;
  configDir: string;
  project: string;
  env: RemoteEnvName;
  wpPath: string;
  op: "pull" | "push" | "restore" | "deploy";
  write: boolean;
  ssh?: SshSession;
}): Promise<{ complete: (outcome: "wrote" | "copied" | "drop") => Promise<void> }> {
  const token = randomBytes(8).toString("hex");
  const holder = holderFor(input.project);
  const envLabel = label(input.env);
  const ssh = input.ssh ?? (await connectSsh(input.remote));
  const owned = !input.ssh;
  let generation = 0;
  try {
    const result = await execGuard(ssh, "acquire", input.wpPath, holder, input.op, token);
    if (!result.ok) {
      throw new Error(guardBusyMessage(envLabel, result.holder, result.op, result.until, Math.floor(Date.now() / 1000)));
    }
    generation = result.generation;
    if (input.write) {
      const remembered = rememberedGeneration(input.configDir, input.remote.host, input.wpPath);
      if (guardAllowsWrite(remembered, generation) === "changed") {
        await execGuard(ssh, "release", input.wpPath, holder, input.op, token);
        throw new Error(guardChangedMessage(envLabel));
      }
    }
  } finally {
    if (owned) ssh.dispose();
  }

  let settled = false;
  return {
    async complete(outcome: "wrote" | "copied" | "drop") {
      if (settled) return;
      settled = true;
      const again = await connectSsh(input.remote);
      try {
        if (outcome === "wrote") {
          const bumped = await execGuard(again, "bump", input.wpPath, holder, input.op, token);
          if (!bumped.ok) throw new Error(guardBusyMessage(envLabel, bumped.holder, bumped.op, bumped.until, Math.floor(Date.now() / 1000)));
          rememberGeneration(input.configDir, input.remote.host, input.wpPath, bumped.generation);
        } else if (outcome === "copied") {
          rememberGeneration(input.configDir, input.remote.host, input.wpPath, generation);
        }
        await execGuard(again, "release", input.wpPath, holder, input.op, token);
      } finally {
        again.dispose();
      }
    },
  };
}

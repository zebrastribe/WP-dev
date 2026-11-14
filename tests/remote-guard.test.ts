import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SAFE_SYNC_EXCLUDES } from "../packages/sync-engine/src/sync-excludes.js";
import {
  buildRemoteGuardScript,
  guardAllowsWrite,
  guardBusyMessage,
  guardChangedMessage,
  guardTargetKey,
  parseGuardResult,
} from "../packages/sync-engine/src/remote-guard.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function run(
  wp: string,
  action: "acquire" | "release" | "bump",
  token: string,
  holder = "local:local-evi",
  env: Record<string, string> = {},
) {
  const script = buildRemoteGuardScript({ action, wpPath: wp, holder, op: "push", token, ttlSeconds: 120 });
  try {
    const stdout = execFileSync("sh", ["-c", script], {
      encoding: "utf8",
      env: { ...process.env, ...env },
    });
    return { code: 0, stdout };
  } catch (error) {
    const failed = error as { status?: number; stdout?: string };
    return { code: failed.status ?? 1, stdout: failed.stdout ?? "" };
  }
}

describe("remote server guard", () => {
  it("lets the holder through and stops a second writer", () => {
    const root = mkdtempSync(join(tmpdir(), "wpdev-guard-"));
    dirs.push(root);
    const wp = join(root, "public_html");
    const first = run(wp, "acquire", "a".repeat(16));
    expect(parseGuardResult(first.stdout, first.code)).toEqual({ ok: true, generation: 0 });
    const second = run(wp, "acquire", "b".repeat(16), "cloud:aa11bb22");
    const busy = parseGuardResult(second.stdout, second.code);
    expect(busy.ok).toBe(false);
    if (!busy.ok) {
      expect(busy.holder).toBe("local:local-evi");
      expect(guardBusyMessage("Production", busy.holder, busy.op, busy.until, Math.floor(Date.now() / 1000))).toMatch(
        /Production is in use by local:local-evi \(push\)/,
      );
    }
    expect(run(wp, "release", "b".repeat(16)).code).toBe(2);
    expect(run(wp, "release", "a".repeat(16)).code).toBe(0);
    expect(run(wp, "acquire", "b".repeat(16)).code).toBe(0);
  });

  it("bumps the generation only for the holder", () => {
    const root = mkdtempSync(join(tmpdir(), "wpdev-guard-"));
    dirs.push(root);
    const wp = join(root, "public_html");
    const token = "c".repeat(16);
    expect(run(wp, "acquire", token).code).toBe(0);
    const bumped = parseGuardResult(run(wp, "bump", token).stdout, 0);
    expect(bumped).toEqual({ ok: true, generation: 1 });
    expect(guardAllowsWrite(0, 1)).toBe("changed");
    expect(guardAllowsWrite(1, 1)).toBe("ok");
    expect(guardAllowsWrite(null, 0)).toBe("ok");
    expect(guardChangedMessage("Staging")).toBe("Staging changed after the last pull. Pull before you push.");
    expect(run(wp, "bump", "d".repeat(16)).code).toBe(2);
  });

  it("takes over an expired lock and keeps the generation", () => {
    const root = mkdtempSync(join(tmpdir(), "wpdev-guard-"));
    dirs.push(root);
    const wp = join(root, "public_html");
    const guard = join(root, ".wp-dev-guard", "public_html");
    mkdirSync(join(guard, "lock"), { recursive: true });
    writeFileSync(join(guard, "lock", "meta"), "cloud:old\npush\n1\nbbbbbbbbbbbbbbbb\n");
    writeFileSync(join(guard, "generation"), "4\n");
    const taken = parseGuardResult(run(wp, "acquire", "e".repeat(16)).stdout, 0);
    expect(taken).toEqual({ ok: true, generation: 4 });
  });

  it("keeps the lock out of the site when the parent cannot be written", () => {
    const root = mkdtempSync(join(tmpdir(), "wpdev-guard-"));
    dirs.push(root);
    const parent = join(root, "locked");
    const home = join(root, "home");
    const wp = join(parent, "public_html");
    mkdirSync(wp, { recursive: true });
    mkdirSync(home, { recursive: true });
    chmodSync(parent, 0o555);
    try {
      expect(run(wp, "acquire", "f".repeat(16), "local:local-evi", { HOME: home }).code).toBe(0);
      expect(existsSync(join(wp, ".wpdev-guard"))).toBe(false);
      expect(existsSync(join(home, ".wp-dev-guard", "public_html", "lock", "meta"))).toBe(true);
    } finally {
      chmodSync(parent, 0o755);
    }
  });

  it("does not steal a lock whose metadata is not written yet", () => {
    const root = mkdtempSync(join(tmpdir(), "wpdev-guard-"));
    dirs.push(root);
    const wp = join(root, "public_html");
    const guard = join(root, ".wp-dev-guard", "public_html");
    mkdirSync(join(guard, "lock"), { recursive: true });
    const fresh = run(wp, "acquire", "a".repeat(16));
    expect(fresh.code).toBe(2);
    execFileSync("touch", ["-d", "1 minute ago", join(guard, "lock")]);
    expect(run(wp, "acquire", "b".repeat(16)).code).toBe(0);
  });

  it("rejects paths, names, and replies that cannot be used", () => {
    const token = "a".repeat(16);
    const base = { action: "acquire" as const, wpPath: "/var/www/html", holder: "local:site", op: "push", token };
    expect(() => buildRemoteGuardScript({ ...base, wpPath: "relative" })).toThrow(/cannot be used/);
    expect(() => buildRemoteGuardScript({ ...base, wpPath: "/var/www/../html" })).toThrow(/cannot be used/);
    expect(() => buildRemoteGuardScript({ ...base, token: "short" })).toThrow(/cannot be used/);
    expect(() => buildRemoteGuardScript({ ...base, holder: "has space" })).toThrow(/cannot be used/);
    expect(() => buildRemoteGuardScript({ ...base, ttlSeconds: 10 })).toThrow(/cannot be used/);
    expect(() => parseGuardResult("nope", 1)).toThrow(/Could not lock the server/);
    expect(() => parseGuardResult("WPDEV_GUARD_OK\nWPDEV_GUARD_GENERATION 1.5\n", 0)).toThrow(/generation/);
    expect(guardAllowsWrite(null, 3)).toBe("changed");
    expect(guardAllowsWrite(3, 3)).toBe("ok");
    expect(guardAllowsWrite(null, -1)).toBe("changed");
    expect(guardTargetKey(" host ", "/var/www/html")).toBe("host|/var/www/html");
    expect(SAFE_SYNC_EXCLUDES).toContain(".wpdev-guard");
    const root = mkdtempSync(join(tmpdir(), "wpdev-guard-"));
    dirs.push(root);
    expect(run(join(root, "public_html"), "release", token).code).toBe(0);
  });
});

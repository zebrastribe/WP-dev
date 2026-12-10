import { spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { connect as netConnect } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { LoadedConfig } from "../config/load.js";
import { logInfo } from "../utils/logger.js";
import {
  getPublishedLocalAccess,
  readWpPortFromDockerEnvFile,
  dockerComposeEnvPath,
} from "../utils/published-local-urls.js";

/**
 * The only port WP-dev cloud is allowed to know.
 * WordPress, HTTPS, and the terminal runners stay on whatever port each project published.
 * Do not change this without the same change in WP-dev-cloud `apps/control-web/src/localProbe.ts`.
 */
export const COMPANION_BEACON_PORT = 8870;

export type CompanionRecord = {
  project: string;
  configDir: string;
  site: string;
  admin: string;
  wpPort: number;
  /** Public production URL from this project's config. Cloud uses it to tell locals apart. */
  productionUrl?: string;
  updatedAt: string;
};

export function companionDir(): string {
  return process.env.WPDEV_COMPANION_DIR ?? join(homedir(), ".wp-dev", "companions");
}

export function companionBeaconPort(): number {
  const raw = process.env.WPDEV_COMPANION_BEACON_PORT;
  if (!raw) return COMPANION_BEACON_PORT;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : COMPANION_BEACON_PORT;
}

function fileNameForProject(project: string): string {
  const safe = project.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return `${safe || "wp-dev-site"}.json`;
}

function readRecord(path: string): CompanionRecord | null {
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as Partial<CompanionRecord>;
    if (!data.project || !data.site || !data.admin || !data.configDir) return null;
    if (!Number.isFinite(data.wpPort) || (data.wpPort ?? 0) <= 0) return null;
    const record = data as CompanionRecord;
    if (typeof data.productionUrl !== "string" || !data.productionUrl.trim()) {
      delete record.productionUrl;
    }
    return record;
  } catch {
    return null;
  }
}

function portAnswers(port: number, timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = netConnect({ host: "127.0.0.1", port });
    const done = (ok: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

/** Companions whose WordPress port still accepts a connection. */
export async function listLiveCompanions(): Promise<CompanionRecord[]> {
  let names: string[] = [];
  try {
    names = readdirSync(companionDir()).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
  const records = names
    .map((name) => readRecord(join(companionDir(), name)))
    .filter((row): row is CompanionRecord => row !== null);
  const live: CompanionRecord[] = [];
  for (const row of records) {
    if (await portAnswers(row.wpPort)) live.push(row);
  }
  return live.sort((a, b) => a.project.localeCompare(b.project));
}

export function writeCompanionRecord(record: CompanionRecord): void {
  const dir = companionDir();
  mkdirSync(dir, { recursive: true });
  const dest = join(dir, fileNameForProject(record.project));
  const tmp = `${dest}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o644 });
  renameSync(tmp, dest);
}

export function removeCompanionRecord(project: string): void {
  const dest = join(companionDir(), fileNameForProject(project));
  rmSync(dest, { force: true });
}

export async function readBeaconHealth(port = companionBeaconPort()): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(800) });
    if (!res.ok) return false;
    const body = (await res.json()) as { product?: string };
    return body.product === "wp-dev";
  } catch {
    return false;
  }
}

function allowedBeaconOrigin(origin: string | undefined): string | null {
  if (!origin) return null;
  const extra = (process.env.WPDEV_COMPANION_ORIGINS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (extra.includes(origin)) return origin;
  const cloud = (process.env.WPDEV_CLOUD_ORIGIN ?? "").trim();
  if (cloud && origin === cloud) return origin;
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) return origin;
  return null;
}

/** Loopback JSON only. WordPress ports are never chosen here. */
export function startCompanionBeacon(port = companionBeaconPort()): Promise<Server> {
  const server = createServer((req, res) => {
    const origin = allowedBeaconOrigin(req.headers.origin);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Vary", "Origin");
    if (origin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
      res.setHeader("Access-Control-Allow-Private-Network", "true");
    }
    if (req.method === "OPTIONS") {
      res.writeHead(origin ? 204 : 403);
      res.end();
      return;
    }
    if (req.method !== "GET") {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "method_not_allowed" }));
      return;
    }
    void listLiveCompanions().then((companions) => {
      const body = {
        ok: true,
        product: "wp-dev",
        beaconPort: port,
        companions: companions.map(({ configDir: _configDir, ...row }) => row),
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve(server);
    });
  });
}

/** Built CLI the beacon should keep running. Dev `tsx` entry points are not used for the service. */
export function companionCliScript(): string | null {
  const entry = process.argv[1];
  if (!entry) return null;
  const candidates = [
    entry.endsWith("/cli.js") || entry.endsWith("\\cli.js") ? entry : "",
    join(dirname(entry), "..", "dist", "cli.js"),
    join(dirname(entry), "dist", "cli.js"),
  ].filter(Boolean);
  return candidates.find((path) => existsSync(path)) ?? null;
}

function quoteExecArg(value: string): string {
  return `"${value.replace(/"/g, '\\"')}"`;
}

/** User service text. Docker restarts WordPress; this restarts the beacon the same way. */
export function systemdUnitText(node: string, script: string): string {
  const origins = (process.env.WPDEV_COMPANION_ORIGINS ?? "").trim();
  const cloud = (process.env.WPDEV_CLOUD_ORIGIN ?? "").trim();
  const envLines = [
    origins ? `Environment=WPDEV_COMPANION_ORIGINS=${origins}` : "",
    cloud ? `Environment=WPDEV_CLOUD_ORIGIN=${cloud}` : "",
  ]
    .filter(Boolean)
    .map((line) => `${line}\n`)
    .join("");
  return `[Unit]
Description=WP-dev companion beacon
After=default.target

[Service]
ExecStart=${quoteExecArg(node)} ${quoteExecArg(script)} companion serve
${envLines}Restart=always
RestartSec=2

[Install]
WantedBy=default.target
`;
}

export function launchdPlist(node: string, script: string): string {
  const esc = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.wp-dev.companion</string>
  <key>ProgramArguments</key>
  <array>
    <string>${esc(node)}</string>
    <string>${esc(script)}</string>
    <string>companion</string>
    <string>serve</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
</dict>
</plist>
`;
}

function runQuiet(command: string, args: string[]): boolean {
  try {
    return spawnSync(command, args, { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
}

function companionServiceDir(): string {
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "LaunchAgents");
  }
  const configHome = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  return join(configHome, "systemd", "user");
}

/** A reboot service is installed only when the operator asks for one. */
export function companionKeepaliveEnabled(): boolean {
  return process.env.WPDEV_COMPANION_KEEPALIVE === "1" && process.env.WPDEV_COMPANION_BEACON !== "off";
}

/** Installs a user service that brings the beacon back after reboot. Does not restart a healthy beacon. */
export function syncCompanionKeepalive(): void {
  if (!companionKeepaliveEnabled()) return;
  const script = companionCliScript();
  if (!script) return;
  const node = process.execPath;
  if (process.platform === "linux") {
    const dir = companionServiceDir();
    const dest = join(dir, "wp-dev-companion.service");
    const text = systemdUnitText(node, script);
    let current = "";
    try {
      current = readFileSync(dest, "utf8");
    } catch {
      current = "";
    }
    if (current === text) return;
    mkdirSync(dir, { recursive: true });
    writeFileSync(dest, text, { mode: 0o644 });
    runQuiet("systemctl", ["--user", "daemon-reload"]);
    runQuiet("systemctl", ["--user", "enable", "wp-dev-companion.service"]);
    return;
  }
  if (process.platform === "darwin") {
    const dir = companionServiceDir();
    const dest = join(dir, "com.wp-dev.companion.plist");
    const text = launchdPlist(node, script);
    mkdirSync(dir, { recursive: true });
    writeFileSync(dest, text, { mode: 0o644 });
    const uid = process.getuid?.();
    if (uid != null) {
      runQuiet("launchctl", ["bootout", `gui/${uid}`, dest]);
      runQuiet("launchctl", ["bootstrap", `gui/${uid}`, dest]);
    }
  }
}

async function ensureBeaconProcess(): Promise<void> {
  if (process.env.WPDEV_COMPANION_BEACON === "off") return;
  const port = companionBeaconPort();
  if (await readBeaconHealth(port)) return;
  if (companionKeepaliveEnabled()) {
    syncCompanionKeepalive();
    if (process.platform === "linux") {
      runQuiet("systemctl", ["--user", "restart", "wp-dev-companion.service"]);
    }
  }
  for (let i = 0; i < 30; i++) {
    if (await readBeaconHealth(port)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  const script = companionCliScript() ?? process.argv[1];
  if (!script) {
    console.error(`Companion beacon is not running on 127.0.0.1:${port}.`);
    return;
  }
  const child = spawn(process.execPath, [script, "companion", "serve"], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();
  for (let i = 0; i < 20; i++) {
    if (await readBeaconHealth(port)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  console.error(
    `Companion beacon did not answer on 127.0.0.1:${port}. ` +
      `The local site can still run. WP-dev cloud finds local sites only through that beacon.`,
  );
}

export async function publishLocalCompanion(loaded: LoadedConfig): Promise<void> {
  const access = getPublishedLocalAccess(loaded);
  const wpPort = readWpPortFromDockerEnvFile(dockerComposeEnvPath(loaded));
  if (wpPort == null) {
    logInfo("companion: skipped publish, docker/.env has no WP_PORT");
    return;
  }
  const productionUrl = loaded.config.production?.url?.trim();
  writeCompanionRecord({
    project: loaded.config.project,
    configDir: loaded.configDir,
    site: access.site,
    admin: access.admin,
    wpPort,
    ...(productionUrl ? { productionUrl } : {}),
    updatedAt: new Date().toISOString(),
  });
  await ensureBeaconProcess();
  logInfo(`companion: published ${loaded.config.project} on port ${wpPort}`);
}

export function withdrawLocalCompanion(project: string): void {
  removeCompanionRecord(project);
  logInfo(`companion: withdrew ${project}`);
}

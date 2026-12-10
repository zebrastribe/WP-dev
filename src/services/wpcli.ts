import {
  chownSync,
  copyFileSync,
  createReadStream,
  existsSync,
  readdirSync,
  readFileSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { execa } from "execa";
import type { RemoteEnvConfig, WpDevConfig } from "../config/schema.js";
import type { SshSession } from "./ssh.js";
import {
  buildComposeEnv,
  dockerComposeProjectId,
  getComposeProjectDir,
  getDockerComposeLeadArgs,
} from "./docker-compose.js";
import { resolveFromConfigDir } from "../config/load.js";
import { DEFAULT_DOCKER_ENV_PORTS, persistEnvContent, setEnvValueInContent, writeEnvFile } from "../utils/compose-env.js";
import { resolveHostIdentity } from "../utils/host-paths.js";
import { posixShellArg, posixShellQuote } from "../utils/shell-quote.js";
import { sanitizeCliError } from "../utils/sanitize-cli-error.js";
import { resolveNetworkEnvForCompose, getComposeEnvPath } from "../utils/compose-prerequisites.js";

const CONTAINER_WP_PATH = "/var/www/html";

export type WpLocalRawOptions = {
  input?: Readable | Buffer;
  /** Run the wpcli container as root so it can edit wp-config.php after host-owned chown (fix-permissions). */
  runUserRoot?: boolean;
};

/**
 * Get network env for wpcli compose operations.
 * Creates a minimal LoadedConfig to call resolveNetworkEnvForCompose.
 */
function getWpcliNetworkEnv(
  configDir: string,
  config: WpDevConfig,
): Record<string, string> {
  try {
    const loaded = {
      configDir,
      configPath: join(configDir, "wp-dev.config.json"),
      config,
    };
    return resolveNetworkEnvForCompose(loaded as any);
  } catch {
    // Fallback: return empty if network env resolution fails
    return {};
  }
}

export async function wpLocalRaw(
  configDir: string,
  config: WpDevConfig,
  wpArgs: string[],
  execOptions: WpLocalRawOptions = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const projectDir = getComposeProjectDir(configDir, config);
  const service = config.local.composeService;
  const composeLead = [
    ...getDockerComposeLeadArgs(config),
  ];
  const runArgs = [
    "run",
    "--rm",
    "-e",
    "HTTP_HOST=localhost",
    "-e",
    "REQUEST_URI=/",
    "-e",
    "HTTPS=off",
    ...(execOptions.runUserRoot ? (["--user", "0"] as const) : []),
    "-T",
    service,
    "wp",
    ...wpArgs,
    ...(execOptions.runUserRoot ? (["--allow-root"] as const) : []),
    `--path=${CONTAINER_WP_PATH}`,
  ];

  // Get network env for compose operations (works with old .env files)
  const networkEnv = getWpcliNetworkEnv(configDir, config);
  const env = buildComposeEnv(projectDir, { env: networkEnv });

  let r = await execa("docker", [...composeLead, ...runArgs], {
    cwd: projectDir,
    reject: false,
    env,
    ...(execOptions.input !== undefined ? { input: execOptions.input } : {}),
  });
  const composePluginBroken =
    r.exitCode !== 0 &&
    (r.stderr.includes("Invalid Plugins:") ||
      r.stderr.includes("unknown shorthand flag: 'p' in -p") ||
      r.stdout.includes("Invalid Plugins:") ||
      r.stdout.includes("unknown shorthand flag: 'p' in -p"));
  if (composePluginBroken) {
    const fallbackLead = [
      "-p",
      dockerComposeProjectId(config),
      "-f",
      config.local.composeFile,
    ];
    r = await execa("docker-compose", [...fallbackLead, ...runArgs], {
      cwd: projectDir,
      reject: false,
      env,
      ...(execOptions.input !== undefined ? { input: execOptions.input } : {}),
    });
  }
  return {
    stdout: typeof r.stdout === "string" ? r.stdout : String(r.stdout ?? ""),
    stderr: typeof r.stderr === "string" ? r.stderr : String(r.stderr ?? ""),
    exitCode: r.exitCode ?? 1,
  };
}

const MYSQL_READY_MAX_ATTEMPTS = 45;
const MYSQL_READY_INTERVAL_MS = 2000;

async function tryLocalMysqlPing(
  configDir: string,
  config: WpDevConfig,
): Promise<boolean> {
  const projectDir = getComposeProjectDir(configDir, config);
  // Get network env for compose operations (works with old .env files)
  const networkEnv = getWpcliNetworkEnv(configDir, config);
  const env = buildComposeEnv(projectDir, { env: networkEnv });

  const r = await execa(
    "docker",
    [
      ...getDockerComposeLeadArgs(config),
      "exec",
      "-T",
      "db",
      "sh",
      "-c",
      'mysqladmin ping -h localhost -uroot -p"$MYSQL_ROOT_PASSWORD"',
    ],
    { cwd: projectDir, reject: false, env },
  );
  return r.exitCode === 0;
}

/** Waits until the Compose `db` container accepts connections (after `up` / volume recreate). */
export async function waitForLocalMysqlReady(
  configDir: string,
  config: WpDevConfig,
): Promise<void> {
  for (let i = 0; i < MYSQL_READY_MAX_ATTEMPTS; i++) {
    if (await tryLocalMysqlPing(configDir, config)) return;
    await delay(MYSQL_READY_INTERVAL_MS);
  }
  throw new Error(
    "Local MySQL did not become ready in time. Is `wp-dev up` running and the `db` container healthy? Check docker/.env credentials.",
  );
}

/** True when local WP-CLI sees an installed site (Docker reachable, DB up, core installed). */
export async function isLocalWpInstalled(
  configDir: string,
  config: WpDevConfig,
): Promise<boolean> {
  const r = await wpLocalRaw(configDir, config, ["core", "is-installed"]);
  return r.exitCode === 0;
}

/** Fail fast when sync runs inside the terminal container (no Docker socket). */
export function assertNotInTerminalContainerWithoutDocker(): void {
  if (existsSync("/.dockerenv") && !existsSync("/var/run/docker.sock")) {
    throw new Error(
      "This sync command must run on your host (or a runner with the Docker socket), not inside the browser terminal container. From the project directory on the host: `npm run wp-dev -- pull|push …`.",
    );
  }
}

export async function assertLocalWpInstalled(
  configDir: string,
  config: WpDevConfig,
): Promise<void> {
  if (!(await isLocalWpInstalled(configDir, config))) {
    assertNotInTerminalContainerWithoutDocker();
    throw new Error(
      "Local WordPress is not installed or docker services are not running. Run `wp-dev up` and complete the WordPress install (or pull from remote) first.",
    );
  }
}

/** Assert remote WP is installed; returns the resolved install path (may differ from config). */
export async function assertRemoteWpInstalled(
  ssh: SshSession,
  remotePath: string,
): Promise<string> {
  const check = await resolveRemoteWpPath(ssh, remotePath);
  if (!check.installed || !check.path) {
    throw new Error(
      `Remote WordPress not found or WP-CLI failed at path: ${remotePath}. stderr: ${check.stderr ?? ""}${check.hint ?? ""}`,
    );
  }
  return check.path;
}

export async function resolveRemoteWpPath(
  ssh: SshSession,
  remotePath: string,
): Promise<{ installed: boolean; path?: string; stderr?: string; hint?: string }> {
  const base = remotePath.replace(/\/$/, "");
  const rel = base.replace(/^\/+/, "");
  const candidates = Array.from(
    new Set([base, rel, `${base}/public_html`, `${rel}/public_html`].filter(Boolean)),
  );

  let firstErr = "";
  for (const p of candidates) {
    const r = await ssh.exec(`wp core is-installed ${remoteWpPathFlag(p)}`);
    if (!firstErr) firstErr = r.stderr ?? "";
    if (r.code === 0) {
      return { installed: true, path: p };
    }
  }
  return {
    installed: false,
    stderr: firstErr,
    hint:
      `\nHint: No WordPress install detected at ${candidates.join(", ")}. ` +
      `For first-time staging setup, run push staging once to seed files, complete the remote WordPress installer, then run push staging again.`,
  };
}

/**
 * Remote `wp --path=…` fragment. Single-quoted POSIX paths only; never wrap in double quotes
 * or WP-CLI receives quote characters inside the path value.
 */
export function remoteWpPathFlag(remotePath: string): string {
  return `--path=${posixShellQuote(remotePath)}`;
}

export async function wpRemoteExec(
  ssh: SshSession,
  remotePath: string,
  wpArgs: string[],
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const inner = wpArgs.map(posixShellArg).join(" ");
  return ssh.exec(`wp ${inner} ${remoteWpPathFlag(remotePath)}`);
}

export async function wpRemoteDbExport(
  ssh: SshSession,
  remotePath: string,
  remoteSqlPath: string,
): Promise<void> {
  const r = await wpRemoteExec(ssh, remotePath, [
    "db",
    "export",
    remoteSqlPath,
    "--single-transaction",
    "--quick",
  ]);
  if (r.code !== 0) {
    throw new Error(`Remote wp db export failed: ${r.stderr || r.stdout}`);
  }
}

export async function wpRemoteDbImport(
  ssh: SshSession,
  remotePath: string,
  remoteSqlPath: string,
): Promise<void> {
  const r = await wpRemoteExec(ssh, remotePath, [
    "db",
    "import",
    remoteSqlPath,
  ]);
  if (r.code !== 0) {
    throw new Error(`Remote wp db import failed: ${r.stderr || r.stdout}`);
  }
}

export async function wpRemoteSearchReplace(
  ssh: SshSession,
  remotePath: string,
  from: string,
  to: string,
): Promise<void> {
  const r = await wpRemoteExec(ssh, remotePath, [
    "search-replace",
    from,
    to,
    "--skip-columns=guid",
    "--precise",
    // Yoast / other plugin tables share the prefix but are not always registered.
    "--all-tables-with-prefix",
  ]);
  if (r.code !== 0) {
    throw new Error(`Remote wp search-replace failed: ${r.stderr || r.stdout}`);
  }
}

export async function wpRemoteForceSiteUrls(
  ssh: SshSession,
  remotePath: string,
  url: string,
): Promise<void> {
  for (const key of ["home", "siteurl"] as const) {
    const r = await wpRemoteExec(ssh, remotePath, ["option", "update", key, url]);
    if (r.code !== 0) {
      throw new Error(`Remote wp option update ${key} failed: ${r.stderr || r.stdout}`);
    }
  }
}

export async function wpLocalForceSiteUrls(
  configDir: string,
  config: WpDevConfig,
  url: string,
): Promise<void> {
  for (const key of ["home", "siteurl"] as const) {
    const r = await wpLocalRaw(configDir, config, ["option", "update", key, url]);
    if (r.exitCode !== 0) {
      throw new Error(`Local wp option update ${key} failed: ${r.stderr || r.stdout}`);
    }
  }
}

export async function wpLocalGetTablePrefix(
  configDir: string,
  config: WpDevConfig,
): Promise<string | undefined> {
  const r = await wpLocalRaw(configDir, config, ["config", "get", "table_prefix", "--type=variable"]);
  if (r.exitCode !== 0) return undefined;
  const prefix = (r.stdout || "").trim();
  return prefix !== "" ? prefix : undefined;
}

export async function wpRemoteGetTablePrefix(
  ssh: SshSession,
  remotePath: string,
): Promise<string | undefined> {
  const r = await wpRemoteExec(ssh, remotePath, [
    "config",
    "get",
    "table_prefix",
    "--type=variable",
  ]);
  if (r.code !== 0) return undefined;
  const prefix = (r.stdout || "").trim();
  return prefix !== "" ? prefix : undefined;
}

/** Fail closed when local dump prefix would not match remote wp-config table_prefix. */
export function assertTablePrefixesCompatible(
  localPrefix: string | undefined,
  remotePrefix: string | undefined,
  context: string,
): void {
  const local = (localPrefix ?? "").trim();
  const remote = (remotePrefix ?? "").trim();
  if (!local || !remote) {
    throw new Error(
      `${context}: could not read table_prefix (local=${local || "?"}, remote=${remote || "?"}). ` +
        `Refusing DB import to avoid orphan tables. Fix wp-config table_prefix on both sides and retry.`,
    );
  }
  if (local !== remote) {
    throw new Error(
      `${context}: table_prefix mismatch (local "${local}" vs remote "${remote}"). ` +
        `Align remote wp-config.php $table_prefix (excluded from rsync) with local before push/restore, ` +
        `or change the local prefix to match. Refusing DB import.`,
    );
  }
}

/** Remote wp-config write. The database password is stdin, not a process argument. */
export function remoteWpConfigBootstrap(input: {
  wpPath: string;
  name: string;
  user: string;
  password: string;
  host: string;
  prefix: string;
}): { command: string; stdin: string } {
  const php = String.raw`
$pass = rtrim(stream_get_contents(STDIN), "\r\n");
$name = getenv("WPDEV_DB_NAME");
$user = getenv("WPDEV_DB_USER");
$host = getenv("WPDEV_DB_HOST");
$prefix = getenv("WPDEV_DB_PREFIX");
$path = getenv("WPDEV_CONFIG_PATH");
if ($pass === "" || !is_string($name) || $name === "" || !is_string($path) || $path === "") {
  fwrite(STDERR, "missing db settings\n");
  exit(1);
}
$salt = function () { return bin2hex(random_bytes(32)); };
$q = function ($v) { return var_export((string) $v, true); };
$keys = ["AUTH_KEY","SECURE_AUTH_KEY","LOGGED_IN_KEY","NONCE_KEY","AUTH_SALT","SECURE_AUTH_SALT","LOGGED_IN_SALT","NONCE_SALT"];
$body = "<?php\n";
$body .= "define( 'DB_NAME', " . $q($name) . " );\n";
$body .= "define( 'DB_USER', " . $q($user) . " );\n";
$body .= "define( 'DB_PASSWORD', " . $q($pass) . " );\n";
$body .= "define( 'DB_HOST', " . $q($host) . " );\n";
$body .= "define( 'DB_CHARSET', 'utf8mb4' );\n";
$body .= "define( 'DB_COLLATE', '' );\n";
foreach ($keys as $key) { $body .= "define( '" . $key . "', " . $q($salt()) . " );\n"; }
$body .= "\$table_prefix = " . $q($prefix) . ";\n";
$body .= "if ( ! defined( 'ABSPATH' ) ) {\n  define( 'ABSPATH', __DIR__ . '/' );\n}\n";
$body .= "require_once ABSPATH . 'wp-settings.php';\n";
if (file_put_contents($path, $body) === false) { fwrite(STDERR, "write failed\n"); exit(1); }
`;
  const configPath = `${input.wpPath.replace(/\/$/, "")}/wp-config.php`;
  const command = [
    `WPDEV_DB_NAME=${posixShellArg(input.name)}`,
    `WPDEV_DB_USER=${posixShellArg(input.user)}`,
    `WPDEV_DB_HOST=${posixShellArg(input.host)}`,
    `WPDEV_DB_PREFIX=${posixShellArg(input.prefix)}`,
    `WPDEV_CONFIG_PATH=${posixShellArg(configPath)}`,
    `php -r ${posixShellArg(php)}`,
  ].join(" ");
  return { command, stdin: input.password };
}

export async function wpRemoteBootstrapConfigFromRemoteDb(
  ssh: SshSession,
  remotePath: string,
  remote: RemoteEnvConfig,
  fallbackTablePrefix?: string,
): Promise<string> {
  if (!remote.db) {
    throw new Error(
      `Remote DB settings are missing for ${remotePath}. Add staging.db/production.db in wp-dev.config.json to enable first-time bootstrap.`,
    );
  }
  const dbPrefix = remote.db.prefix?.trim() || fallbackTablePrefix || "wp_";
  const base = remotePath.replace(/\/$/, "");
  const rel = base.replace(/^\/+/, "");
  const candidates = Array.from(
    new Set([base, rel, `${base}/public_html`, `${rel}/public_html`].filter(Boolean)),
  );
  let lastErr = "";
  for (const p of candidates) {
    const bootstrap = remoteWpConfigBootstrap({
      wpPath: p,
      name: remote.db.name,
      user: remote.db.user,
      password: remote.db.password,
      host: remote.db.host,
      prefix: dbPrefix,
    });
    const r = await ssh.exec(bootstrap.command, { stdin: bootstrap.stdin });
    if (r.code === 0) return p;
    lastErr = sanitizeCliError(r.stderr || r.stdout);
  }
  throw new Error(
    `Remote wp config create failed at ${remotePath}: ${lastErr}. ` +
      `Verify staging.db settings and remote path.`,
  );
}

function upsertDotenvKey(
  envPath: string,
  key: string,
  value: string,
  loaded: { configDir: string; config: { project: string } },
): void {
  const current = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
  const next = setEnvValueInContent(current, key, value);
  // Pass loaded so writeEnvFile chowns host:www-data (UI runner is root).
  persistEnvContent(envPath, next, loaded);
}

function ensureComposeDotenv(configDir: string, config: WpDevConfig): string {
  const projectDir = getComposeProjectDir(configDir, config);
  const envPath = join(projectDir, ".env");
  if (existsSync(envPath)) return envPath;
  const example = join(projectDir, ".env.example");
  if (existsSync(example)) {
    copyFileSync(example, envPath);
    return envPath;
  }
  writeEnvFile(envPath, `WP_PORT=${DEFAULT_DOCKER_ENV_PORTS.WP_PORT}\n`);
  return envPath;
}

/**
 * After importing a remote dump, align local `$table_prefix` and Compose env so WP-CLI
 * (search-replace, etc.) matches the imported tables. Pull excludes wp-config.php from rsync.
 */
export async function wpLocalAlignTablePrefixAfterImport(
  configDir: string,
  config: WpDevConfig,
  tablePrefix: string,
): Promise<void> {
  await waitForLocalMysqlReady(configDir, config);
  const envPath = ensureComposeDotenv(configDir, config);
  upsertDotenvKey(envPath, "WORDPRESS_TABLE_PREFIX", tablePrefix, {
    configDir,
    config: { project: config.project },
  });

  let r = await wpLocalRaw(
    configDir,
    config,
    ["config", "set", "table_prefix", tablePrefix, "--type=variable"],
    { runUserRoot: true },
  );
  if (r.exitCode !== 0) {
    r = await wpLocalRaw(
      configDir,
      config,
      ["config", "set", "table_prefix", tablePrefix],
      { runUserRoot: true },
    );
  }
  if (r.exitCode !== 0) {
    throw new Error(
      `Could not set local table_prefix to "${tablePrefix}" (wp config set failed). stderr: ${r.stderr || r.stdout}\n` +
        `Set WORDPRESS_TABLE_PREFIX=${tablePrefix} in docker/.env, run wp-dev down && wp-dev up, then pull again.`,
    );
  }
}

export async function wpLocalDbImportFromFile(
  configDir: string,
  config: WpDevConfig,
  hostSqlPath: string,
): Promise<void> {
  await waitForLocalMysqlReady(configDir, config);
  const stream = createReadStream(hostSqlPath);
  const r = await wpLocalRaw(configDir, config, ["db", "import", "-"], {
    input: stream,
  });
  if (r.exitCode !== 0) {
    throw new Error(`Local wp db import failed: ${r.stderr || r.stdout}`);
  }
}

/** Best-effort remove of root-owned `.wp-dev-export-*.sql` temps in the WP bind mount. */
function removeWpDevExportTemp(path: string, configDir: string): void {
  try {
    unlinkSync(path);
    return;
  } catch {
    /* may be root-owned after container export */
  }
  try {
    const { uid, gid } = resolveHostIdentity(configDir);
    chownSync(path, uid, gid);
    unlinkSync(path);
  } catch {
    /* leave for next sweep / fix-permissions */
  }
}

function sweepStaleWpDevExports(configDir: string, config: WpDevConfig): void {
  const root = resolveFromConfigDir(configDir, config.local.wpRoot);
  let names: string[] = [];
  try {
    names = readdirSync(root).filter(
      (n) => n.startsWith(".wp-dev-export-") && n.endsWith(".sql"),
    );
  } catch {
    return;
  }
  for (const n of names) {
    removeWpDevExportTemp(join(root, n), configDir);
  }
}

/** Export DB to a host path by writing via the bind-mounted wp root (handles large dumps). */
export async function wpLocalDbExportToFile(
  configDir: string,
  config: WpDevConfig,
  hostSqlPath: string,
): Promise<void> {
  await waitForLocalMysqlReady(configDir, config);
  sweepStaleWpDevExports(configDir, config);
  const fileName = `.wp-dev-export-${Date.now()}.sql`;
  const containerPath = `${CONTAINER_WP_PATH}/${fileName}`;
  // Export as root so temporary dump file can always be created on bind-mounted wp root.
  const r = await wpLocalRaw(
    configDir,
    config,
    ["db", "export", containerPath, "--single-transaction", "--quick"],
    {
      runUserRoot: true,
    },
  );
  if (r.exitCode !== 0) {
    throw new Error(`Local wp db export failed: ${r.stderr || r.stdout}`);
  }
  const mounted = resolveFromConfigDir(configDir, join(config.local.wpRoot, fileName));
  try {
    copyFileSync(mounted, hostSqlPath);
  } finally {
    removeWpDevExportTemp(mounted, configDir);
    sweepStaleWpDevExports(configDir, config);
  }
}

export async function wpLocalSearchReplace(
  configDir: string,
  config: WpDevConfig,
  from: string,
  to: string,
): Promise<void> {
  const r = await wpLocalSearchReplaceRaw(configDir, config, from, to, false);
  if (r.exitCode !== 0) {
    throw new Error(`Local wp search-replace failed: ${r.stderr || r.stdout}`);
  }
}

export function parseSearchReplaceReplacementCount(stdout: string): number {
  const m = (stdout || "").match(/Made (\d+) replacements?/i);
  if (!m) return 0;
  const n = Number.parseInt(m[1], 10);
  return Number.isFinite(n) ? n : 0;
}

async function wpLocalSearchReplaceRaw(
  configDir: string,
  config: WpDevConfig,
  from: string,
  to: string,
  regex: boolean,
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  const args = [
    "search-replace",
    from,
    to,
    "--skip-columns=guid",
    "--precise",
    // Yoast / other plugin tables share the prefix but are not always registered.
    "--all-tables-with-prefix",
  ];
  if (regex) args.push("--regex");
  const r = await wpLocalRaw(configDir, config, args);
  return {
    exitCode: r.exitCode,
    stdout: r.stdout || "",
    stderr: r.stderr || "",
  };
}

/** Regex search-replace in the local DB; returns WP-CLI replacement count. */
export async function wpLocalSearchReplaceRegex(
  configDir: string,
  config: WpDevConfig,
  pattern: string,
  replacement: string,
): Promise<number> {
  const r = await wpLocalSearchReplaceRaw(configDir, config, pattern, replacement, true);
  if (r.exitCode !== 0) {
    throw new Error(`Local wp search-replace (regex) failed: ${r.stderr || r.stdout}`);
  }
  return parseSearchReplaceReplacementCount(r.stdout);
}

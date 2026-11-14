import { useCallback, useEffect, useState } from "react";
import {
  checkStagingDbConnection,
  getTerminalJobStatus,
  loadStagingDbSecrets,
  loadSimplyStatus,
  loadLocalStatus,
  loadWpDevConfigDetailed,
  runTerminalAction,
  saveDockerEnvSecrets,
  saveWpDevConfig,
  type TerminalAction,
  type LocalStatus,
  verifySimplyApi,
} from "./api";
import { useAdminAuth } from "./AdminAuthProvider";
import { logAdmin } from "./adminLog";
import { EXAMPLE_WP_DEV_CONFIG } from "./generated/exampleConfig";
import { useRunnerSecrets } from "./useRunnerSecrets";

const STEP_LABELS = ["Connect", "Live SSH", "Staging", "First backup", "Ready"] as const;
/** Wizard step index for staging — always in the rail (optional via checkbox). */
const STAGING_STEP = 2;

type SetupWorkflow = "pull" | "local-only";

/** Best-effort site URL from SSH hostname (for DB search-replace after pull). */
function guessSiteUrlFromSshHost(host: string): string {
  const h = host.trim().toLowerCase().replace(/^ssh\./, "");
  if (!h || !h.includes(".")) return "";
  return `https://${h}`;
}

function isMacBrowser(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac/i.test(navigator.platform || navigator.userAgent);
}

function wizardStepAfter(current: number): number {
  return Math.min(STEP_LABELS.length - 1, current + 1);
}

function wizardStepBefore(current: number): number {
  return Math.max(0, current - 1);
}

type WizardAlert = { tone: "info" | "success" | "error"; text: string };
type TerminalPrepState = {
  command: string;
  copied: boolean;
  message: string;
} | null;
type TerminalRunState = {
  running: boolean;
  output: string;
} | null;

const PULL_TERMINAL_HINT = [
  "Run commands in a terminal (not in the browser).",
  "Use the repo root (folder with package.json).",
  "Pull/push can take time for large media or DB.",
  "If a command fails, copy the error and run: npm run wp-dev -- doctor <env>",
].join("\n");

const PUSH_TERMINAL_HINT = [
  "Push runs in your terminal, not in the browser.",
  "Run the copied command in the repo root (folder with package.json).",
  "wp-dev will sync local files/db to remote staging; this is destructive on staging data.",
  "Done: command exits and wp-dev logs command … finished ok.",
  "Failed: terminal prints the error; run wp-dev doctor staging first for SSH/path checks.",
].join("\n");

/** Staging placeholder when user has no real staging server (from repo example config). */
const STAGING_PLACEHOLDER = {
  host: EXAMPLE_WP_DEV_CONFIG.staging.host,
  user: EXAMPLE_WP_DEV_CONFIG.staging.user,
  path: EXAMPLE_WP_DEV_CONFIG.staging.path,
  url: EXAMPLE_WP_DEV_CONFIG.staging.url,
} as const;

/** Same localhost staging Cloud uses for its managed loopback site. */
const LOCALHOST_STAGING = {
  host: "127.0.0.1",
  port: 2222,
  user: "lab",
  path: "/var/www/html",
  url: "http://127.0.0.1:18080",
  identityFile: "infra/.lab-keys/lab_ed25519",
} as const;

type StagingChoice = "skip" | "localhost" | "server";

function isLoopbackHost(host: string): boolean {
  const name = host.trim().toLowerCase();
  return name === "127.0.0.1" || name === "localhost" || name === "::1";
}

function stagingChoiceFromHost(host: string): StagingChoice {
  if (isLoopbackHost(host)) return "localhost";
  if (!host.trim() || host.includes("example.invalid")) return "skip";
  return "server";
}

const LAB_FLAG = "wpdev-localhost-lab";
const OWN_STAGING_KEY = "wpdev-own-staging";

function readOwnStaging(): Partial<Remote> | null {
  try {
    const raw = localStorage.getItem(OWN_STAGING_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Remote>;
    if (!parsed.host?.trim() || isLoopbackHost(parsed.host)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Production placeholder for local-only workflow until user configures real production. */
const PRODUCTION_PLACEHOLDER = {
  host: "production.example.invalid",
  user: "deploy",
  path: "/var/www/production-not-used",
  url: "https://production.example.invalid",
} as const;

type Remote = {
  host: string;
  user: string;
  path: string;
  url: string;
  port?: number;
  identityFile?: string;
  db?: {
    host: string;
    name: string;
    user: string;
    password: string;
    prefix?: string;
  };
  /** Staging browser HTTP basic auth (Apache .htaccess). */
  httpAuth?: {
    enabled: boolean;
    username: string;
    password: string;
  };
};

export type WizardData = {
  project: string;
  local: {
    url: string;
    path: string;
    composeFile: string;
    composeProjectName?: string;
    composeService: string;
    wpRoot: string;
  };
  staging: Remote;
  production: Remote;
  simply?: { account: string };
};

function emptyRemote(): Remote {
  return { host: "", user: "", path: "", url: "" };
}

function generateHttpAuthPassword(): string {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

function defaultHttpAuth(): NonNullable<Remote["httpAuth"]> {
  return { enabled: true, username: "staging", password: generateHttpAuthPassword() };
}

function parseHttpAuthFromConfig(staging: Remote | undefined): Remote["httpAuth"] | undefined {
  const raw = staging?.httpAuth;
  if (!raw || typeof raw !== "object") return undefined;
  const username = String(raw.username ?? "").trim();
  const password = String(raw.password ?? "");
  if (!username || !password) return undefined;
  return {
    enabled: raw.enabled !== false,
    username,
    password,
  };
}

function defaults(): WizardData {
  const ex = EXAMPLE_WP_DEV_CONFIG;
  return {
    project: ex.project,
    local: {
      url: ex.local.url,
      path: ex.local.path,
      composeFile: ex.local.composeFile,
      composeService: ex.local.composeService,
      wpRoot: ex.local.wpRoot,
    },
    staging: { ...STAGING_PLACEHOLDER },
    production: emptyRemote(),
    simply: undefined,
  };
}

function parseStagingDbFromConfig(remote: Remote | undefined): Remote["db"] | undefined {
  const db = remote?.db;
  if (!db?.host?.trim() || !db?.name?.trim() || !db?.user?.trim() || !db?.password?.trim()) {
    return undefined;
  }
  return {
    host: db.host.trim(),
    name: db.name.trim(),
    user: db.user.trim(),
    password: db.password,
    prefix: db.prefix?.trim() ?? "",
  };
}

function toJson(
  data: WizardData,
  existing: Record<string, unknown> | null = null,
): Record<string, unknown> {
  const normalizeRemote = (r: Remote, opts?: { keepHttpAuth?: boolean }): Remote => {
    // Keep DB secrets out of wp-dev.config.json; they are stored in local docker/.env.
    // staging.httpAuth stays in config (needed to re-apply / show credentials).
    const out: Remote = {
      ...r,
      db: undefined,
    };
    if (!opts?.keepHttpAuth) {
      delete out.httpAuth;
    } else if (out.httpAuth && (!out.httpAuth.password?.trim() || !out.httpAuth.username?.trim())) {
      delete out.httpAuth;
    }
    return out;
  };
  // Preserve on-disk local keys the form does not edit (themePath, themeSlug, …).
  const prevLocal =
    existing &&
    typeof existing.local === "object" &&
    existing.local !== null &&
    !Array.isArray(existing.local)
      ? (existing.local as Record<string, unknown>)
      : {};
  const local: Record<string, unknown> = { ...prevLocal, ...data.local };
  if (!String(local.composeProjectName ?? "").trim()) {
    delete local.composeProjectName;
  }
  // Preserve unknown keys (e.g. sync.*) from the on-disk config.
  const o: Record<string, unknown> = existing ? { ...existing } : {};
  o.project = data.project.trim();
  o.local = local;
  o.staging = normalizeRemote(data.staging, { keepHttpAuth: true });
  o.production = normalizeRemote(data.production);
  if (data.simply?.account?.trim()) {
    o.simply = { account: data.simply.account.trim().toUpperCase() };
  } else {
    delete o.simply;
  }
  return o;
}

const DRAFT_KEY = "wpdev-wizard-draft";

function alignLocalUrlToCurrentBrowser(url: string): { value: string; changed: boolean } {
  try {
    const saved = new URL(url);
    const browser = new URL(window.location.origin);
    const isLocal =
      saved.hostname === "localhost" ||
      saved.hostname === "127.0.0.1" ||
      saved.hostname === "::1";
    if (!isLocal) return { value: url, changed: false };
    if (saved.origin === browser.origin) return { value: url, changed: false };
    saved.protocol = browser.protocol;
    saved.hostname = browser.hostname;
    saved.port = browser.port;
    return { value: saved.toString().replace(/\/$/, ""), changed: true };
  } catch {
    return { value: url, changed: false };
  }
}

export function Wizard({ surface = "setup" }: { surface?: "setup" | "tools" | "http-auth" } = {}) {
  const { authenticated, authVersion, requestUnlock } = useAdminAuth();
  const {
    terminalAuth,
    runnerMessage,
    canRun,
  } = useRunnerSecrets("Unlock admin and run npm run wp-dev -- up to enable browser deploy.");
  const [step, setStep] = useState(0);
  const [data, setData] = useState<WizardData>(defaults);
  /** Full on-disk config so Wizard save does not drop unknown keys (e.g. sync.*). */
  const [existingConfig, setExistingConfig] = useState<Record<string, unknown> | null>(null);
  const [labOn, setLabOn] = useState(false);
  const [serverOn, setServerOn] = useState(false);
  const [stagingPick, setStagingPick] = useState<"lab" | "server">("server");
  const stagingChoice: StagingChoice =
    labOn && serverOn
      ? stagingPick === "lab"
        ? "localhost"
        : "server"
      : labOn
        ? "localhost"
        : serverOn
          ? "server"
          : "skip";
  const [savedStagingHost, setSavedStagingHost] = useState("");
  const hasStagingServer = stagingChoice !== "skip";
  const [httpAuthPasswordVisible, setHttpAuthPasswordVisible] = useState(false);
  const [useProviderIntegration, setUseProviderIntegration] = useState(false);
  const [terminalAuthDraft, setTerminalAuthDraft] = useState("");
  const [terminalWorkdir, setTerminalWorkdir] = useState("/workspace");
  const [terminalSettingsBusy, setTerminalSettingsBusy] = useState(false);
  const [terminalSettingsMessage, setTerminalSettingsMessage] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  /** Never stored in localStorage draft; optional write to host docker/.env after config save. */
  const [providerApiKey, setProviderApiKey] = useState("");
  const [providerKeyPresent, setProviderKeyPresent] = useState<boolean | null>(null);
  const [providerApiTestBusy, setProviderApiTestBusy] = useState(false);
  const [providerKeySaveBusy, setProviderKeySaveBusy] = useState(false);
  const [providerKeySaveMessage, setProviderKeySaveMessage] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const [dbCheckBusy, setDbCheckBusy] = useState(false);
  const [dbCheckMessage, setDbCheckMessage] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const [dbSaveBusy, setDbSaveBusy] = useState(false);
  const [dbSaveMessage, setDbSaveMessage] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const [alert, setAlert] = useState<WizardAlert | null>(null);
  const [loading, setLoading] = useState(true);
  const [localStatus, setLocalStatus] = useState<LocalStatus | null>(null);
  const [setupWorkflow, setSetupWorkflow] = useState<SetupWorkflow | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveBlocked, setSaveBlocked] = useState<string | null>(null);
  const [terminalPrep, setTerminalPrep] = useState<TerminalPrepState>(null);
  const [terminalRun, setTerminalRun] = useState<TerminalRunState>(null);
  /** Cleared when host/user/path change; set when SSH test or doctor succeeds. */
  const [pathVerified, setPathVerified] = useState<{ staging: boolean; production: boolean }>({
    staging: false,
    production: false,
  });

  useEffect(() => {
    if (terminalAuth) setTerminalAuthDraft(terminalAuth);
  }, [terminalAuth]);

  useEffect(() => {
    setPathVerified((prev) => ({ ...prev, staging: false }));
  }, [data.staging.host, data.staging.user, data.staging.path]);

  useEffect(() => {
    setPathVerified((prev) => ({ ...prev, production: false }));
  }, [data.production.host, data.production.user, data.production.path]);

  const goStep = useCallback((n: number) => {
    const i = Math.max(0, Math.min(STEP_LABELS.length - 1, n));
    logAdmin("info", `Wizard: step → ${i + 1} ${STEP_LABELS[i]}`);
    setStep(i);
  }, []);

  const goNext = useCallback(() => {
    setStep((s) => {
      if (setupWorkflow === "local-only" && s < 4) return 4;
      if (s === 2) return 4;
      return wizardStepAfter(s);
    });
  }, [setupWorkflow]);

  const goPrev = useCallback(() => {
    setStep((s) => {
      if (s === 4) return setupWorkflow === "local-only" ? 0 : 2;
      if (s === 3) return setupWorkflow === "local-only" ? 0 : 2;
      return wizardStepBefore(s);
    });
  }, [setupWorkflow]);

  useEffect(() => {
    logAdmin("info", "Wizard: opened");
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      logAdmin("info", "Wizard: loading configuration from API or draft");
      try {
        const [loadedResult, status] = await Promise.all([
          loadWpDevConfigDetailed(),
          loadLocalStatus(),
        ]);
        if (cancelled) return;
        if (status.ok) {
          setLocalStatus(status);
          if (status.needsSetup) {
            setSetupWorkflow(status.hasSyncedContent ? "local-only" : "pull");
          }
        }
        if (loadedResult.status === "invalid") {
          setSaveBlocked("Config file is corrupt or invalid JSON. Fix the file on disk or restore from backup first.");
          setAlert({
            tone: "error",
            text:
              `Corrupt wp-dev.config.json: ${loadedResult.detail} ` +
              "Fix the file on disk (or restore a backup) before saving from Setup — Save would overwrite it.",
          });
        } else if (loadedResult.status === "ok" && typeof loadedResult.config.project === "string") {
          setSaveBlocked(null);
          const loaded = loadedResult.config;
          setExistingConfig(loaded as Record<string, unknown>);
          const loadedLocalUrl = String((loaded.local as WizardData["local"])?.url ?? defaults().local.url);
          const aligned = alignLocalUrlToCurrentBrowser(loadedLocalUrl);
          if (aligned.changed) {
            logAdmin(
              "warn",
              "Wizard: local.url did not match current browser origin; adjusted in form",
              `from=${loadedLocalUrl} to=${aligned.value}`,
            );
          }
          setData({
            project: String(loaded.project),
            local: {
              url: aligned.value,
              path: String((loaded.local as WizardData["local"])?.path ?? "./docker"),
              composeFile: String(
                (loaded.local as WizardData["local"])?.composeFile ?? "docker-compose.yml",
              ),
              composeProjectName: String(
                (loaded.local as WizardData["local"])?.composeProjectName ?? "",
              ),
              composeService: String(
                (loaded.local as WizardData["local"])?.composeService ?? "wpcli",
              ),
              wpRoot: String((loaded.local as WizardData["local"])?.wpRoot ?? "./wordpress"),
            },
            staging: {
              host: String((loaded.staging as Remote)?.host ?? STAGING_PLACEHOLDER.host),
              user: String((loaded.staging as Remote)?.user ?? "deploy"),
              path: String((loaded.staging as Remote)?.path ?? STAGING_PLACEHOLDER.path),
              url: String((loaded.staging as Remote)?.url ?? STAGING_PLACEHOLDER.url),
              port:
                typeof (loaded.staging as Remote)?.port === "number"
                  ? Number((loaded.staging as Remote)?.port)
                  : undefined,
              identityFile: String((loaded.staging as Remote)?.identityFile ?? ""),
              db: parseStagingDbFromConfig(loaded.staging as Remote),
              httpAuth: parseHttpAuthFromConfig(loaded.staging as Remote),
            },
            production: {
              host: String((loaded.production as Remote)?.host ?? ""),
              user: String((loaded.production as Remote)?.user ?? ""),
              path: String((loaded.production as Remote)?.path ?? ""),
              url: String((loaded.production as Remote)?.url ?? ""),
              port:
                typeof (loaded.production as Remote)?.port === "number"
                  ? Number((loaded.production as Remote)?.port)
                  : undefined,
              identityFile: String((loaded.production as Remote)?.identityFile ?? ""),
              db: parseStagingDbFromConfig(loaded.production as Remote),
            },
            simply:
              loaded.simply &&
              typeof loaded.simply === "object" &&
              (loaded.simply as { account?: string }).account
                ? { account: String((loaded.simply as { account: string }).account) }
                : undefined,
          });
          const loadedStagingHost = String((loaded.staging as Remote)?.host ?? "");
          setSavedStagingHost(loadedStagingHost);
          const choice = stagingChoiceFromHost(loadedStagingHost);
          const own = readOwnStaging();
          const labRemembered = localStorage.getItem(LAB_FLAG) === "1";
          setLabOn(choice === "localhost" || labRemembered);
          setServerOn(choice === "server" || (choice === "localhost" && Boolean(own?.host)));
          setStagingPick(choice === "localhost" ? "lab" : "server");
          if (choice === "localhost") {
            setData((current) => ({
              ...current,
              staging: {
                ...current.staging,
                host: own?.host ?? "",
                user: own?.user ?? "",
                path: own?.path ?? "",
                url: own?.url ?? "",
                port: typeof own?.port === "number" ? own.port : undefined,
                identityFile: own?.identityFile ?? "",
              },
            }));
          }
          setUseProviderIntegration(Boolean(loaded.simply));
          if (aligned.changed) {
            setAlert({
              tone: "info",
              text: `Adjusted local.url in the form to match this browser (${aligned.value}). Click Save to persist this port change.`,
            });
          } else {
            setAlert(null);
          }
        } else if (loadedResult.status === "unreadable") {
          logAdmin("warn", "Wizard: config file exists but is unreadable");
          setSaveBlocked("Config file exists but is not readable. Fix file permissions first.");
          setAlert({
            tone: "error",
            text: `wp-dev.config.json exists but is not readable: ${loadedResult.detail}`,
          });
        } else if (loadedResult.status === "error") {
          setAlert({
            tone: "error",
            text: `Could not load wp-dev.config.json: ${loadedResult.detail}`,
          });
        } else {
          // status is "missing" - try localStorage draft or show defaults
          setSaveBlocked(null);
          const raw = localStorage.getItem(DRAFT_KEY);
          if (raw) {
            try {
              const d = JSON.parse(raw) as WizardData;
              if (d && d.project) {
                setData(d);
                logAdmin("info", "Wizard: restored draft from localStorage", `project=${d.project}`);
                setAlert({
                  tone: "info",
                  text: "Restored an unsaved draft from this browser. Continue editing or save to write wp-dev.config.json.",
                });
              }
            } catch (e) {
              logAdmin("warn", "Wizard: draft in localStorage is invalid JSON", e instanceof Error ? e.message : "");
            }
          } else {
            logAdmin("info", "Wizard: no server config and no draft — using defaults");
            setAlert({
              tone: "info",
              text: "No wp-dev.config.json on the server yet. Defaults are shown — complete the steps and save.",
            });
          }
        }
      } catch (e) {
        logAdmin("error", "Wizard: load failed unexpectedly", e instanceof Error ? e.message : String(e));
        setAlert({
          tone: "error",
          text: `Could not finish loading: ${e instanceof Error ? e.message : String(e)}`,
        });
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!authenticated) return;
    let cancelled = false;
    (async () => {
      const secrets = await loadStagingDbSecrets();
      if (cancelled || !secrets.ok) return;
      if (
        !secrets.host.trim() &&
        !secrets.name.trim() &&
        !secrets.user.trim() &&
        !secrets.password
      ) {
        return;
      }
      setData((d) => ({
        ...d,
        staging: {
          ...d.staging,
          db: {
            host: secrets.host,
            name: secrets.name,
            user: secrets.user,
            password: secrets.password,
            prefix: secrets.prefix,
          },
        },
      }));
    })();
    return () => {
      cancelled = true;
    };
  }, [authenticated, authVersion]);

  useEffect(() => {
    const t = window.setTimeout(() => {
      try {
        // Never persist DB / HTTP-auth passwords in the draft.
        const draft = structuredClone(data) as typeof data;
        if (draft.staging?.db) draft.staging.db = { ...draft.staging.db, password: "" };
        if (draft.staging?.httpAuth) {
          draft.staging.httpAuth = { ...draft.staging.httpAuth, password: "" };
        }
        if (draft.production?.db) {
          draft.production.db = { ...draft.production.db, password: "" };
        }
        localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
      } catch (e) {
        logAdmin("warn", "Wizard: could not write draft to localStorage", e instanceof Error ? e.message : String(e));
      }
    }, 400);
    return () => window.clearTimeout(t);
  }, [data]);

  const refreshSimplyStatus = useCallback(async () => {
    const r = await loadSimplyStatus();
    if (r.ok) {
      setProviderKeyPresent(r.apiKeyPresent);
      return;
    }
    setProviderKeyPresent(null);
  }, []);

  useEffect(() => {
    void refreshSimplyStatus();
  }, [refreshSimplyStatus]);

  const patch = useCallback(<K extends keyof WizardData>(key: K, val: WizardData[K]) => {
    setData((d) => ({ ...d, [key]: val }));
  }, []);

  const patchLocal = (key: keyof WizardData["local"], val: string) => {
    setData((d) => ({ ...d, local: { ...d.local, [key]: val } }));
  };

  const patchRemote = (
    env: "staging" | "production",
    key: "host" | "user" | "path" | "url" | "identityFile",
    val: string,
  ) => {
    setData((d) => ({ ...d, [env]: { ...d[env], [key]: val } }));
  };
  const patchRemotePort = (env: "staging" | "production", val: string) => {
    const n = Number.parseInt(val, 10);
    setData((d) => ({
      ...d,
      [env]: {
        ...d[env],
        port: Number.isFinite(n) && n > 0 ? n : undefined,
      },
    }));
  };
  const patchRemoteDb = (
    env: "staging" | "production",
    key: "host" | "name" | "user" | "password" | "prefix",
    val: string,
  ) => {
    setData((d) => ({
      ...d,
      [env]: {
        ...d[env],
        db: {
          host: d[env].db?.host ?? "",
          name: d[env].db?.name ?? "",
          user: d[env].db?.user ?? "",
          password: d[env].db?.password ?? "",
          prefix: d[env].db?.prefix ?? "",
          [key]: val,
        },
      },
    }));
  };

  const saveSimplyKeyNow = useCallback(async (): Promise<{ ok: true } | { ok: false; error: string }> => {
    const key = providerApiKey.trim();
    if (!key) return { ok: false, error: "Enter a Simply API key first." };
    const r = await saveDockerEnvSecrets({ WPDEV_SIMPLY_API_KEY: key });
    if (!r.ok) return { ok: false, error: "error" in r ? r.error : "unknown_error" };
    await refreshSimplyStatus();
    return { ok: true };
  }, [providerApiKey, refreshSimplyStatus]);

  const saveStagingDbSecretsNow = useCallback(async (): Promise<{ ok: true } | { ok: false; error: string }> => {
    const dbHost = data.staging.db?.host?.trim() || "";
    const dbName = data.staging.db?.name?.trim() || "";
    const dbUser = data.staging.db?.user?.trim() || "";
    const dbPass = data.staging.db?.password || "";
    if (!dbHost || !dbName || !dbUser || !dbPass) {
      return { ok: false, error: "Fill staging.db host/name/user/password first." };
    }
    const r = await saveDockerEnvSecrets({
        WPDEV_STAGING_DB_HOST: dbHost,
        WPDEV_STAGING_DB_NAME: dbName,
        WPDEV_STAGING_DB_USER: dbUser,
        WPDEV_STAGING_DB_PASSWORD: dbPass,
        ...(data.staging.db?.prefix?.trim()
          ? { WPDEV_STAGING_DB_PREFIX: data.staging.db.prefix.trim() }
          : {}),
      });
    if (!r.ok) return { ok: false, error: "error" in r ? r.error : "unknown_error" };
    return { ok: true };
  }, [data.staging.db]);

  const saveTerminalSettingsNow = useCallback(async (): Promise<{ ok: true } | { ok: false; error: string }> => {
    const auth = terminalAuthDraft.trim();
    const workdir = terminalWorkdir.trim();
    const payload: Record<string, string> = {};
    if (auth) payload.WPDEV_TERMINAL_AUTH = auth;
    if (workdir) payload.WPDEV_TERMINAL_WORKDIR = workdir;
    if (!Object.keys(payload).length) {
      return { ok: false, error: "Set terminal auth and/or working directory first." };
    }
    const r = await saveDockerEnvSecrets(payload);
    if (!r.ok) return { ok: false, error: "error" in r ? r.error : "unknown_error" };
    return { ok: true };
  }, [terminalAuthDraft, terminalWorkdir]);

  const runTerminalCommand = async (
    cmd: string,
    kind: "plain" | "pull" | "push" = "plain",
    action?: TerminalAction,
    args?: Record<string, string>,
  ) => {
    const runnerKind = kind === "push" || kind === "pull" ? "sync" : "terminal";
    let copied = false;
    if (action) {
      logAdmin("info", `Wizard: runner ${action}`, cmd);
      setTerminalRun({ running: true, output: "Starting command...\n" });
      const started = await runTerminalAction(action, args, runnerKind);
      if (started.ok) {
        // Match runner TTL (~30m); do not abandon a live job and invite a second run.
        for (let i = 0; i < 1800; i += 1) {
          const status = await getTerminalJobStatus(started.jobId, runnerKind);
          if (!status.ok) {
            setTerminalRun({
              running: false,
              output: `Runner status error: ${status.error}`,
            });
            setAlert({
              tone: "error",
              text: `Runner status error: ${status.error}\n\nDo not start the same job again until you check the host.`,
            });
            return false;
          }
          setTerminalRun({
            running: status.status === "running",
            output: status.output || "Running...",
          });
          if (status.status === "done") {
            logAdmin(
              status.exitCode === 0 ? "info" : "error",
              `Wizard: runner ${action} finished`,
              `exit=${status.exitCode ?? 1}`,
            );
            const ok = status.exitCode === 0;
            if (ok && (action === "ssh_test" || action === "wpdev_doctor")) {
              const envArg = args?.env;
              const which =
                envArg === "staging" || envArg === "production"
                  ? envArg
                  : args?.path &&
                      data.staging.path.trim() &&
                      args.path === data.staging.path.trim()
                    ? "staging"
                    : args?.path &&
                        data.production.path.trim() &&
                        args.path === data.production.path.trim()
                      ? "production"
                      : null;
              if (which) {
                setPathVerified((prev) => ({ ...prev, [which]: true }));
              }
            }
            if (!ok && (action === "ssh_test" || action === "wpdev_doctor")) {
              const envArg = args?.env;
              if (envArg === "staging" || envArg === "production") {
                setPathVerified((prev) => ({ ...prev, [envArg]: false }));
              }
            }
            setAlert({
              tone: ok ? "success" : "error",
              text:
                (ok
                  ? action === "generate_keypair" || action === "show_host_pubkey"
                    ? "Public key is in the output below. Upload that file to the hosting SSH keys."
                    : action === "ssh_test" || action === "wpdev_doctor"
                    ? "Path check passed. Remote path looks like this site’s WordPress root."
                    : "Command completed successfully."
                  : action === "generate_keypair" || action === "show_host_pubkey"
                    ? "No public key on this computer yet. Create it with the command in the list, then show the key again."
                    : action.startsWith("wpdev_staging_http_auth")
                      ? "The staging password was not changed on a server."
                      : `Command failed (exit ${status.exitCode ?? 1}). Fix path/SSH, then re-run Verify path.`) +
                "\n\nSee output in the command output panel below.",
            });
            return ok;
          }
          await new Promise((resolve) => window.setTimeout(resolve, 1000));
        }
        setTerminalRun({
          running: false,
          output:
            "Timed out after 30 minutes waiting for the runner. The job may still be running on the host — check before starting another.",
        });
        setAlert({
          tone: "error",
          text: "Timed out waiting for the runner. Check host logs before starting another job.",
        });
        return false;
      }
      // Runner unavailable/auth failed -> fallback to clipboard flow.
      setTerminalRun({
        running: false,
        output: `Runner unavailable: ${started.error}\n\nFalling back to manual copy/run.`,
      });
    }
    try {
      await navigator.clipboard.writeText(cmd);
      copied = true;
      logAdmin("info", "Wizard: prepared terminal command", cmd);
      const openHint =
        "Command copied. Open Advanced → Terminal, paste (Ctrl+Shift+V), and press Enter.";
      if (kind === "pull") {
        logAdmin(
          "info",
          "Wizard: run copied pull in a terminal — browser has no live progress; watch terminal exit code and logs/wp-dev.log",
        );
        setAlert({
          tone: "info",
          text: `${openHint}\n\nPrepared command:\n${cmd}\n\n${PULL_TERMINAL_HINT}`,
        });
      } else if (kind === "push") {
        logAdmin(
          "info",
          "Wizard: run copied push in a terminal — browser has no live progress; watch terminal exit code",
        );
        setAlert({
          tone: "info",
          text: `${openHint}\n\nPrepared command:\n${cmd}\n\n${PUSH_TERMINAL_HINT}`,
        });
      } else {
        setAlert({ tone: "info", text: `${openHint}\n\nPrepared command:\n${cmd}` });
      }
      setTerminalPrep({
        command: cmd,
        copied: true,
        message: "Prepared and copied. Open Advanced → Terminal, paste, and press Enter.",
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      logAdmin("error", "Wizard: prepare terminal command failed", msg);
      setAlert({
        tone: "error",
        text: `Clipboard permission failed: ${msg}\n\nCommand is shown below. Copy it manually and run it in Advanced → Terminal.`,
      });
      setTerminalPrep({
        command: cmd,
        copied,
        message: "Clipboard failed. Copy command manually from the box below.",
      });
    }
    return false;
  };

  const buildSshTestCommand = (env: "staging" | "production"): string => {
    const remote = data[env];
    const host = remote.host.trim() || "<ssh-host>";
    const user = remote.user.trim() || "<ssh-user>";
    const path = remote.path.trim() || "<wordpress-path>";
    const sshOpts: string[] = ["-o BatchMode=yes", "-o ConnectTimeout=10", "-o UpdateHostKeys=no"];
    if (remote.port != null) sshOpts.push(`-p ${remote.port}`);
    if (remote.identityFile?.trim()) sshOpts.push(`-i ${remote.identityFile.trim()}`);
    return `ssh ${sshOpts.join(" ")} ${user}@${host} 'P=${path}; test -f "$P/wp-config.php" || test -f "$P/wp-config-sample.php" || { echo FAIL: not a WordPress root; exit 1; }; echo Path OK: $P; ls -la "$P" | head; wp --path="$P" --info'`;
  };

  const buildKeypairCommand = (): string => "show ~/.ssh/id_ed25519.pub from this computer";

  const onSave = async () => {
    setSaving(true);
    setAlert(null);
    logAdmin("info", "Wizard: save clicked", `project=${data.project.trim()}`);
    try {
      if (!authenticated) {
        requestUnlock();
        setAlert({
          tone: "error",
          text: "Unlock admin first (top right). Paste WPDEV_ADMIN_SAVE_TOKEN from docker/.env once per browser session.",
        });
        return;
      }
      const workflow = setupWorkflow ?? "pull";
      let production =
        workflow === "local-only" && !data.production.host.trim()
          ? { ...PRODUCTION_PLACEHOLDER, user: data.production.user.trim() || "deploy" }
          : { ...data.production };
      if (workflow === "pull") {
        if (!production.host.trim() || !production.user.trim() || !production.path.trim()) {
          setAlert({
            tone: "error",
            text: "SSH host, user, and remote WordPress path are required. Fill them on the SSH server step.",
          });
          return;
        }
        if (!production.url.trim()) {
          const guessed = guessSiteUrlFromSshHost(production.host);
          if (guessed) production = { ...production, url: guessed };
        }
        if (!production.url.trim()) {
          setAlert({
            tone: "error",
            text: "Add the live site URL (e.g. https://example.com) so wp-dev can fix database links after pull — or use an SSH hostname that looks like a domain.",
          });
          return;
        }
      }
      if (stagingChoice === "server") {
        const entered = data.staging;
        if (
          !entered.host.trim() ||
          entered.host.includes("example.invalid") ||
          !entered.user.trim() ||
          !entered.path.trim() ||
          !entered.url.trim()
        ) {
          setAlert({
            tone: "error",
            text: "Fill the staging SSH host, user, WordPress path, and site URL, or turn the server off.",
          });
          return;
        }
      }
      try {
        localStorage.setItem(LAB_FLAG, labOn ? "1" : "0");
        if (data.staging.host.trim() && !isLoopbackHost(data.staging.host)) {
          localStorage.setItem(
            OWN_STAGING_KEY,
            JSON.stringify({
              host: data.staging.host,
              user: data.staging.user,
              path: data.staging.path,
              url: data.staging.url,
              port: data.staging.port,
              identityFile: data.staging.identityFile,
            }),
          );
        }
      } catch {
        // The browser can refuse storage. The saved staging target still writes.
      }
      const staging =
        stagingChoice === "server"
          ? { ...data.staging }
          : stagingChoice === "localhost"
            ? {
                ...data.staging,
                host: LOCALHOST_STAGING.host,
                port: LOCALHOST_STAGING.port,
                user: LOCALHOST_STAGING.user,
                path: LOCALHOST_STAGING.path,
                url: LOCALHOST_STAGING.url,
                identityFile: LOCALHOST_STAGING.identityFile,
              }
            : { ...STAGING_PLACEHOLDER, user: production.user || data.staging.user || "deploy" };
      const payload = toJson({ ...data, staging, production }, existingConfig);
      const res = await saveWpDevConfig(payload);
      if (!res.ok) {
        const err = "error" in res ? res.error : "unknown";
        setAlert({
          tone: "error",
          text:
            err.includes("write_config_failed")
              ? "Save failed: write_config_failed. The host file may not be writable by the container. Run: chmod u+rw wp-dev.config.json and then save again."
              : `Save failed: ${err}. Check Activity log and logs/wp-dev-admin-api.log. If forbidden, unlock admin again.`,
        });
        return;
      }
      setSavedStagingHost(staging.host);
      let extra = "";
      if (useProviderIntegration && data.simply?.account && providerApiKey.trim()) {
        const keyRes = await saveDockerEnvSecrets({
          WPDEV_SIMPLY_API_KEY: providerApiKey.trim(),
        });
        setProviderApiKey("");
        if (!keyRes.ok) {
          extra = `\n\nSimply API key was NOT saved to docker/.env: ${"error" in keyRes ? keyRes.error : "unknown"}. Config JSON did save. Fix permissions/mount or save token, then save again with the key.`;
          logAdmin("warn", "Wizard: docker/.env secret save failed", "error" in keyRes ? keyRes.error : "");
        } else {
          extra =
            "\n\nSaved WPDEV_SIMPLY_API_KEY to docker/.env. Run `wp-dev down && wp-dev up` so the stack picks it up, then `wp-dev simply test`.";
          logAdmin("info", "Wizard: Simply API key written to docker/.env");
          await refreshSimplyStatus();
        }
      }
      if (
        hasStagingServer &&
        data.staging.db?.host?.trim() &&
        data.staging.db?.name?.trim() &&
        data.staging.db?.user?.trim() &&
        data.staging.db?.password?.trim()
      ) {
        const dbSecretRes = await saveDockerEnvSecrets({
            WPDEV_STAGING_DB_HOST: data.staging.db.host.trim(),
            WPDEV_STAGING_DB_NAME: data.staging.db.name.trim(),
            WPDEV_STAGING_DB_USER: data.staging.db.user.trim(),
            WPDEV_STAGING_DB_PASSWORD: data.staging.db.password,
            ...(data.staging.db.prefix?.trim()
              ? { WPDEV_STAGING_DB_PREFIX: data.staging.db.prefix.trim() }
              : {}),
          });
        if (!dbSecretRes.ok) {
          extra += `\n\nStaging DB secrets were NOT saved to docker/.env: ${"error" in dbSecretRes ? dbSecretRes.error : "unknown"}.`;
        } else {
          extra +=
            "\n\nSaved staging DB credentials to docker/.env (gitignored local file).";
        }
      }
      localStorage.removeItem(DRAFT_KEY);
      logAdmin("info", "Wizard: draft cleared after successful save");
      setAlert({
        tone: "success",
        text:
          "Saved wp-dev.config.json. If you changed project or ports, run: wp-dev down && wp-dev up — then open your local WordPress URL." +
          extra,
      });
      goStep(4);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      logAdmin("error", "Wizard: save threw", msg);
      setAlert({ tone: "error", text: msg });
    } finally {
      setSaving(false);
    }
  };

  const input =
    "w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 shadow-sm focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100";

  const ownServerReady =
    Boolean(data.staging.host.trim()) &&
    !data.staging.host.includes("example.invalid") &&
    Boolean(data.staging.user.trim()) &&
    Boolean(data.staging.path.trim()) &&
    Boolean(data.staging.url.trim());
  const localUrlLooksValid = (() => {
    try {
      const u = new URL(data.local.url.trim());
      return u.protocol === "http:" || u.protocol === "https:";
    } catch {
      return false;
    }
  })();
  const localLink = data.local.url.trim();
  const productionLink = data.production.url.trim();
  const stagingLink = hasStagingServer ? data.staging.url.trim() : "";
  const adminSelfLink = `${window.location.origin}/admin/`;
  const installLink = localLink ? `${localLink.replace(/\/$/, "")}/wp-admin/install.php` : "";
  const workflow = setupWorkflow ?? "pull";
  const permissionsOk =
    localStatus?.writable.wpContent &&
    localStatus?.writable.plugins &&
    localStatus?.writable.upgrade;
  if (loading) {
    return (
      <p className="text-sm text-slate-600 dark:text-slate-400">
        Loading configuration… (see Activity log below if this hangs)
      </p>
    );
  }

  const alertBox =
    alert &&
    (() => {
      const cls =
        alert.tone === "success"
          ? "border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-100"
          : alert.tone === "error"
            ? "border-red-200 bg-red-50 text-red-900 dark:border-red-900 dark:bg-red-950/40 dark:text-red-100"
            : "border-sky-200 bg-sky-50 text-sky-900 dark:border-sky-900 dark:bg-sky-950/40 dark:text-sky-100";
      return (
        <div role="status" className={`whitespace-pre-line rounded-lg border px-4 py-3 text-sm ${cls}`}>
          {alert.text}
        </div>
      );
    })();

  const authOn = data.staging.httpAuth?.enabled === true;
  const stagingPasswordFields = !hasStagingServer ? (
    <p className="text-sm text-slate-600 dark:text-slate-300">Add a staging server on Environments first.</p>
  ) : (
      <div className="space-y-4">
        <p className="text-sm text-slate-600 dark:text-slate-300">
          Visitors sign in before they see staging. Pull and push do not use this password.
        </p>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            className="rounded border-slate-300"
            checked={authOn}
            onChange={(e) => {
              const enabled = e.target.checked;
              setData((d) => ({
                ...d,
                staging: {
                  ...d.staging,
                  httpAuth: { ...(d.staging.httpAuth ?? defaultHttpAuth()), enabled },
                },
              }));
            }}
          />
          Ask for a password on the staging site
        </label>
        <label className="block">
          <span className="text-xs font-medium text-slate-600 dark:text-slate-400">Username</span>
          <input
            className={input}
            value={data.staging.httpAuth?.username ?? "staging"}
            onChange={(e) =>
              setData((d) => ({
                ...d,
                staging: {
                  ...d.staging,
                  httpAuth: { ...(d.staging.httpAuth ?? defaultHttpAuth()), username: e.target.value },
                },
              }))
            }
          />
        </label>
        <label className="block">
          <span className="text-xs font-medium text-slate-600 dark:text-slate-400">Password</span>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <input
              className={input}
              type={httpAuthPasswordVisible ? "text" : "password"}
              value={data.staging.httpAuth?.password ?? ""}
              onChange={(e) =>
                setData((d) => ({
                  ...d,
                  staging: {
                    ...d.staging,
                    httpAuth: { ...(d.staging.httpAuth ?? defaultHttpAuth()), password: e.target.value },
                  },
                }))
              }
            />
            <button
              type="button"
              className="rounded border border-slate-300 bg-white px-2 py-1 text-xs font-medium dark:border-slate-600 dark:bg-slate-800"
              onClick={() => setHttpAuthPasswordVisible((v) => !v)}
            >
              {httpAuthPasswordVisible ? "Hide" : "Show"}
            </button>
            <button
              type="button"
              className="rounded border border-slate-300 bg-white px-2 py-1 text-xs font-medium dark:border-slate-600 dark:bg-slate-800"
              onClick={() =>
                setData((d) => ({
                  ...d,
                  staging: {
                    ...d.staging,
                    httpAuth: { ...(d.staging.httpAuth ?? defaultHttpAuth()), password: generateHttpAuthPassword() },
                  },
                }))
              }
            >
              Generate
            </button>
          </div>
        </label>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => void onSave()}
            className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white dark:bg-slate-100 dark:text-slate-900"
          >
            Save
          </button>
          <button
            type="button"
            className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100"
            onClick={() => {
              if (savedStagingHost.trim().toLowerCase().endsWith(".invalid") || !savedStagingHost.trim()) {
                setAlert({
                  tone: "error",
                  text: "Save on the last step first. The password is applied on the staging server that is saved. Localhost staging is 127.0.0.1 after that save.",
                });
                return;
              }
              void runTerminalCommand(
                authOn
                  ? "npm run wp-dev -- staging-http-auth enable"
                  : "npm run wp-dev -- staging-http-auth disable",
                "plain",
                authOn ? "wpdev_staging_http_auth_enable" : "wpdev_staging_http_auth_disable",
              );
            }}
          >
            {authOn ? "Turn on" : "Turn off"}
          </button>
        </div>
      </div>
  );

  if (surface === "http-auth") {
    return (
      <div className="space-y-4">
        {alertBox}
        {stagingPasswordFields}
      </div>
    );
  }

  return (
    <div className="w-full space-y-6">
      {surface === "setup" && (
      <div className="flex flex-wrap gap-2 text-xs">
        {(workflow === "local-only"
          ? [
              { step: 0, label: "This computer" },
              { step: 4, label: "Ready" },
            ]
          : [
              { step: 0, label: "This computer" },
              { step: 1, label: "Production" },
              { step: 2, label: "Staging" },
              { step: 4, label: "Ready" },
            ]
        ).map((item) => (
          <button
            key={item.label}
            type="button"
            onClick={() => goStep(item.step)}
            className={`rounded-full px-3 py-1 font-medium ${
              step === item.step
                ? "bg-brand-600 text-white"
                : "bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-200"
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>
      )}
      {alertBox}
      {surface === "setup" && terminalRun && (
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs dark:border-slate-700 dark:bg-slate-900/50">
          <p className="font-semibold text-slate-800 dark:text-slate-100">
            Command output {terminalRun.running ? "(running...)" : "(finished)"}
          </p>
          <pre className="mt-2 max-h-64 overflow-auto rounded border border-slate-200 bg-white p-2 text-[11px] dark:border-slate-700 dark:bg-slate-950">
            {terminalRun.output || "No output yet."}
          </pre>
        </div>
      )}

      {step === 0 && surface === "setup" && (
        <div className="space-y-4">
          {localStatus?.needsSetup && (
            <div className="rounded-lg border-2 border-brand-500 bg-brand-50 p-4 dark:border-brand-600 dark:bg-brand-950/30">
              <p className="text-base font-bold text-brand-900 dark:text-brand-100">Getting started</p>
              <p className="mt-1 text-sm text-brand-800 dark:text-brand-200">
                This clone has no synced WordPress site yet. Complete this wizard, then pull from remote or install
                WordPress locally.
              </p>
              {!localStatus.adminBuilt && (
                <p className="mt-2 text-xs text-amber-800 dark:text-amber-200">
                  Admin UI not built — from the repo root run:{" "}
                  <code className="rounded bg-white/80 px-1 dark:bg-slate-900">npm run setup</code>
                </p>
              )}
              {!permissionsOk && localStatus && (
                <p className="mt-2 text-xs text-amber-800 dark:text-amber-200">
                  WordPress file permissions look wrong (plugins may fail to update). Run:{" "}
                  <code className="rounded bg-white/80 px-1 dark:bg-slate-900">npm run wp-dev -- up</code>
                </p>
              )}
              {isMacBrowser() && (
                <p className="mt-2 text-xs text-brand-800 dark:text-brand-200">
                  macOS: from the repo folder run{" "}
                  <code className="rounded bg-white/80 px-1 dark:bg-slate-900">npm run quickstart</code>{" "}
                  — checks Docker Desktop, starts the stack, and opens this wizard. Keep the project under your home
                  folder so Docker can bind-mount <code className="rounded bg-white/80 px-1 dark:bg-slate-900">wordpress/</code>.
                </p>
              )}
            </div>
          )}
          <fieldset className="space-y-2 rounded-lg border border-slate-200 p-4 dark:border-slate-700">
            <legend className="px-1 text-sm font-semibold text-slate-800 dark:text-slate-100">
              What do you want to do?
            </legend>
            <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-slate-200 p-3 hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-900/50">
              <input
                type="radio"
                name="setup-workflow"
                checked={workflow === "pull"}
                onChange={() => {
                  setSetupWorkflow("pull");
                  logAdmin("info", "Wizard: workflow → pull from remote");
                }}
                className="mt-1"
              />
              <span>
                <span className="block text-sm font-medium text-slate-900 dark:text-white">
                  Connect Production and Staging
                </span>
                <span className="text-xs text-slate-600 dark:text-slate-400">
                  Save the servers here. Pull and push are on Sync.
                </span>
              </span>
            </label>
            <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-slate-200 p-3 hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-900/50">
              <input
                type="radio"
                name="setup-workflow"
                checked={workflow === "local-only"}
                onChange={() => {
                  setSetupWorkflow("local-only");
                  logAdmin("info", "Wizard: workflow → local-only");
                }}
                className="mt-1"
              />
              <span>
                <span className="block text-sm font-medium text-slate-900 dark:text-white">
                  New local WordPress
                </span>
                <span className="text-xs text-slate-600 dark:text-slate-400">
                  Skip the servers. Save, then open the WordPress installer.
                </span>
              </span>
            </label>
          </fieldset>
          <p className="text-sm text-slate-600 dark:text-slate-400">
            Project id names this computer’s Docker project. The URL is where WordPress opens.
          </p>
          <label className="block">
            <span className="text-xs font-medium text-slate-600 dark:text-slate-400">Project id *</span>
            <input className={input} value={data.project} onChange={(e) => patch("project", e.target.value)} />
            {!data.project.trim() && (
              <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">Required: used for docker compose project naming.</p>
            )}
          </label>
          <label className="block">
            <span className="text-xs font-medium text-slate-600 dark:text-slate-400">Local site URL *</span>
            <input className={input} value={data.local.url} onChange={(e) => patchLocal("url", e.target.value)} />
            {!localUrlLooksValid && (
              <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">Use full URL, e.g. http://localhost:8891</p>
            )}
          </label>
          <p className="text-xs text-slate-500">
            After save, open this URL in another tab to run the WordPress installer (or continue after a pull).
          </p>
        </div>
      )}

      {step === 0 && surface === "tools" && (
        <div className="space-y-4">
          <div>
            <h2 className="text-lg font-semibold text-slate-900 dark:text-white">Project files</h2>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
              Compose paths, the terminal login, and DNS. The site and the servers stay on Environments.
            </p>
          </div>
          <details open className="rounded-lg border border-slate-200 p-3 dark:border-slate-700">
            <summary className="cursor-pointer text-xs font-medium text-slate-700 dark:text-slate-200">
              Terminal login
            </summary>
            <div className="mt-3 grid gap-3 md:grid-cols-2">
              <label className="block">
                <span className="text-xs font-medium text-slate-600 dark:text-slate-400">Terminal login (user:password)</span>
                <input
                  className={input}
                  type="password"
                  autoComplete="new-password"
                  value={terminalAuthDraft}
                  onChange={(e) => setTerminalAuthDraft(e.target.value)}
                  placeholder="user:password"
                />
              </label>
              <label className="block">
                <span className="text-xs font-medium text-slate-600 dark:text-slate-400">Terminal working directory</span>
                <input
                  className={input}
                  type="text"
                  autoComplete="off"
                  value={terminalWorkdir}
                  onChange={(e) => setTerminalWorkdir(e.target.value)}
                  placeholder="/workspace"
                />
              </label>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                disabled={terminalSettingsBusy}
                onClick={async () => {
                  setTerminalSettingsBusy(true);
                  setTerminalSettingsMessage(null);
                  try {
                    const saved = await saveTerminalSettingsNow();
                    if (!saved.ok) {
                      setTerminalSettingsMessage({ tone: "error", text: `Could not save terminal settings: ${saved.error}` });
                      return;
                    }
                    setTerminalSettingsMessage({
                      tone: "success",
                      text: "Saved terminal settings to docker/.env. Restart stack: wp-dev down && wp-dev up",
                    });
                  } finally {
                    setTerminalSettingsBusy(false);
                  }
                }}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
              >
                {terminalSettingsBusy ? "Saving terminal..." : "Save terminal settings"}
              </button>
            </div>
            {terminalSettingsMessage && (
              <div
                className={`mt-2 rounded border px-3 py-2 text-xs ${
                  terminalSettingsMessage.tone === "success"
                    ? "border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-100"
                    : "border-red-200 bg-red-50 text-red-900 dark:border-red-900 dark:bg-red-950/40 dark:text-red-100"
                }`}
              >
                {terminalSettingsMessage.text}
              </div>
            )}
          </details>
          <details open className="rounded-lg border border-slate-200 p-3 dark:border-slate-700">
            <summary className="cursor-pointer text-xs font-medium text-slate-700 dark:text-slate-200">
              Compose paths
            </summary>
            <div className="mt-3 grid gap-3 md:grid-cols-2">
              <label className="block">
                <span className="text-xs font-medium text-slate-600 dark:text-slate-400">local.path</span>
                <input className={input} value={data.local.path} onChange={(e) => patchLocal("path", e.target.value)} />
              </label>
              <label className="block">
                <span className="text-xs font-medium text-slate-600 dark:text-slate-400">local.composeFile</span>
                <input className={input} value={data.local.composeFile} onChange={(e) => patchLocal("composeFile", e.target.value)} />
              </label>
              <label className="block">
                <span className="text-xs font-medium text-slate-600 dark:text-slate-400">local.composeService</span>
                <input className={input} value={data.local.composeService} onChange={(e) => patchLocal("composeService", e.target.value)} />
              </label>
              <label className="block">
                <span className="text-xs font-medium text-slate-600 dark:text-slate-400">local.wpRoot</span>
                <input className={input} value={data.local.wpRoot} onChange={(e) => patchLocal("wpRoot", e.target.value)} />
              </label>
              <label className="block md:col-span-2">
                <span className="text-xs font-medium text-slate-600 dark:text-slate-400">local.composeProjectName (optional)</span>
                <input
                  className={input}
                  value={data.local.composeProjectName ?? ""}
                  onChange={(e) => patchLocal("composeProjectName", e.target.value)}
                />
              </label>
            </div>
          </details>
        </div>
      )}

      {surface === "setup" && step === 1 && (
        <div className="space-y-4">
          {workflow === "local-only" && (
            <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-100">
              Local-only skips this step. Use Back to return to Connect, or switch the workflow to pull when you want a
              server.
            </p>
          )}
          <p className="text-sm text-slate-600 dark:text-slate-400">
            Production SSH. Staging is optional and comes next. Saved as production in the config.
          </p>
          <label className="block">
            <span className="text-xs font-medium text-slate-600 dark:text-slate-400">
              Production host{workflow === "pull" ? " *" : ""}
            </span>
            <input
              className={input}
              placeholder="ssh.example.com or example.com"
              value={data.production.host}
              onChange={(e) => patchRemote("production", "host", e.target.value)}
            />
          </label>
          <label className="block">
            <span className="text-xs font-medium text-slate-600 dark:text-slate-400">
              Production user{workflow === "pull" ? " *" : ""}
            </span>
            <input
              className={input}
              placeholder="deploy"
              value={data.production.user}
              onChange={(e) => patchRemote("production", "user", e.target.value)}
            />
          </label>
          <label className="block">
            <span className="text-xs font-medium text-slate-600 dark:text-slate-400">
              Live WordPress path{workflow === "pull" ? " *" : ""}
            </span>
            <input
              className={input}
              placeholder="/var/www/live or public_html"
              value={data.production.path}
              onChange={(e) => patchRemote("production", "path", e.target.value)}
            />
          </label>
          <label className="block">
            <span className="text-xs font-medium text-slate-600 dark:text-slate-400">
              Live site URL {workflow === "pull" ? "(optional if SSH host is a domain)" : ""}
            </span>
            <input
              className={input}
              placeholder={
                guessSiteUrlFromSshHost(data.production.host) || "https://example.com"
              }
              value={data.production.url}
              onChange={(e) => patchRemote("production", "url", e.target.value)}
            />
            {workflow === "pull" &&
              !data.production.url.trim() &&
              guessSiteUrlFromSshHost(data.production.host) && (
                <p className="mt-1 text-xs text-slate-500">
                  Will use {guessSiteUrlFromSshHost(data.production.host)} on save.
                </p>
              )}
          </label>
          <p className="text-xs text-slate-500">
            The shell is under Dev Tools → Terminal. Output from buttons on this page shows in the panel above.
          </p>
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-900/50 dark:text-slate-200">
            <p className="font-semibold text-slate-800 dark:text-slate-100">SSH key setup (required)</p>
            <p className="mt-1 font-semibold text-amber-700 dark:text-amber-300">
              Create the key on this computer, then upload <code>~/.ssh/id_ed25519.pub</code> to your hosting SSH keys before pull/push.
            </p>
            <figure className="mt-3" aria-label="Where the SSH key goes">
              <div className="grid gap-2 sm:grid-cols-[1fr_auto_1fr] sm:items-stretch">
                <div className="rounded border border-slate-200 bg-white p-2 dark:border-slate-600 dark:bg-slate-800">
                  <p className="font-semibold text-slate-800 dark:text-slate-100">This computer</p>
                  <p className="mt-1">Private key stays here.</p>
                  <p className="mt-1 font-mono">~/.ssh/id_ed25519</p>
                </div>
                <p className="self-center text-center text-sm font-semibold text-slate-500" aria-hidden="true">
                  →
                </p>
                <div className="rounded border border-slate-200 bg-white p-2 dark:border-slate-600 dark:bg-slate-800">
                  <p className="font-semibold text-slate-800 dark:text-slate-100">Hosting panel</p>
                  <p className="mt-1">Paste the public key only.</p>
                  <p className="mt-1 font-mono">id_ed25519.pub</p>
                </div>
              </div>
              <figcaption className="mt-2 text-slate-600 dark:text-slate-300">
                The word in quotes is a label stored on the key. Type the login in the user and host fields above.
                Simply uses the account user and <span className="font-mono">ssh.simply.com</span>. Hetzner uses{" "}
                <span className="font-mono">root</span> and the server IP.
              </figcaption>
            </figure>
            <ol className="mt-2 list-inside list-decimal space-y-1">
              <li>
                On this computer: <code>ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519 -C &quot;label&quot;</code>
              </li>
              <li>Show SSH public key reads that file. It does not create a key.</li>
              <li>Add <code>~/.ssh/id_ed25519.pub</code> to your hosting SSH keys in the control panel.</li>
              <li>Use the hosting SSH hostname and user in the fields above.</li>
              <li>Run the path check. It must work without a password prompt.</li>
            </ol>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void runTerminalCommand(buildKeypairCommand(), "plain", "show_host_pubkey")}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-100 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
              >
                Show SSH public key
              </button>
              <button
                type="button"
                onClick={() =>
                  void runTerminalCommand(buildSshTestCommand("production"), "plain", "ssh_test", {
                    user: data.production.user.trim(),
                    host: data.production.host.trim(),
                    path: data.production.path.trim(),
                    port: data.production.port != null ? String(data.production.port) : "",
                    identityFile: data.production.identityFile?.trim() ?? "",
                    env: "production",
                  })
                }
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-100 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
              >
                Verify path (production)
              </button>
              <button
                type="button"
                onClick={() =>
                  void runTerminalCommand(
                    "npm run wp-dev -- doctor production --http",
                    "plain",
                    "wpdev_doctor",
                    { env: "production" },
                  )
                }
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-100 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
              >
                Full doctor (production)
              </button>
              {pathVerified.production ? (
                <span className="self-center text-xs font-medium text-emerald-700 dark:text-emerald-300">
                  Path verified
                </span>
              ) : null}
            </div>
            {terminalPrep && (
              <div className="mt-3 rounded-lg border border-slate-200 bg-white p-3 text-xs dark:border-slate-700 dark:bg-slate-900">
                <p className="font-semibold text-slate-800 dark:text-slate-100">
                  Terminal command ready {terminalPrep.copied ? "(copied)" : "(copy manually)"}
                </p>
                <p className="mt-1 text-slate-600 dark:text-slate-300">{terminalPrep.message}</p>
              </div>
            )}
          </div>
          <details className="rounded-lg border border-slate-200 p-3 dark:border-slate-700">
            <summary className="cursor-pointer text-xs font-medium text-slate-700 dark:text-slate-200">
              Optional: production.db bootstrap settings
            </summary>
            <div className="mt-3 grid gap-3 md:grid-cols-2">
              {(["host", "name", "user", "password", "prefix"] as const).map((key) => (
                <label key={key} className="block capitalize">
                  <span className="text-xs font-medium text-slate-600 dark:text-slate-400">
                    production.db.{key}
                  </span>
                  <input
                    className={input}
                    type={key === "password" ? "password" : "text"}
                    value={String(
                      key === "prefix"
                        ? (data.production.db?.prefix ?? "")
                        : (data.production.db?.[key] ?? ""),
                    )}
                    onChange={(e) => patchRemoteDb("production", key, e.target.value)}
                  />
                </label>
              ))}
            </div>
          </details>
          <details className="rounded-lg border border-slate-200 p-3 dark:border-slate-700">
            <summary className="cursor-pointer text-xs font-medium text-slate-700 dark:text-slate-200">
              Advanced production SSH settings
            </summary>
            <div className="mt-3 grid gap-3 md:grid-cols-2">
              <label className="block">
                <span className="text-xs font-medium text-slate-600 dark:text-slate-400">production.port (optional)</span>
                <input
                  className={input}
                  type="number"
                  min={1}
                  max={65535}
                  value={data.production.port ?? ""}
                  onChange={(e) => patchRemotePort("production", e.target.value)}
                />
              </label>
              <label className="block md:col-span-2">
                <span className="text-xs font-medium text-slate-600 dark:text-slate-400">production.identityFile (optional)</span>
                <input
                  className={input}
                  value={data.production.identityFile ?? ""}
                  onChange={(e) => patchRemote("production", "identityFile", e.target.value)}
                  placeholder="~/.ssh/id_ed25519"
                />
              </label>
            </div>
          </details>
        </div>
      )}

      {surface === "setup" && step === STAGING_STEP && (
        <div className="space-y-4">
          <div>
            <h2 className="text-lg font-semibold text-slate-900 dark:text-white">Staging</h2>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
              Turn on the localhost lab, your own server, or both. WP-dev Local stays this site.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <label
              className={`min-w-[11rem] cursor-pointer rounded-xl border px-3 py-2.5 text-left ${
                labOn
                  ? "border-brand-600 bg-brand-50"
                  : "border-slate-200 bg-white hover:border-slate-300 dark:border-slate-700 dark:bg-slate-900"
              }`}
            >
              <span className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={labOn}
                  aria-label="Localhost lab"
                  onChange={(e) => {
                    const on = e.target.checked;
                    logAdmin("info", `Wizard: localhost lab → ${on ? "on" : "off"}`);
                    setLabOn(on);
                    if (on && !serverOn) setStagingPick("lab");
                  }}
                  className="rounded border-slate-300"
                />
                <span className="block text-sm font-semibold text-slate-900 dark:text-white">Localhost lab</span>
              </span>
              <span className="mt-0.5 block pl-6 text-xs text-slate-500">WordPress on this computer</span>
            </label>
            <label
              className={`min-w-[11rem] cursor-pointer rounded-xl border px-3 py-2.5 text-left ${
                serverOn
                  ? "border-brand-600 bg-brand-50"
                  : "border-slate-200 bg-white hover:border-slate-300 dark:border-slate-700 dark:bg-slate-900"
              }`}
            >
              <span className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={serverOn}
                  aria-label="My own server"
                  onChange={(e) => {
                    const on = e.target.checked;
                    logAdmin("info", `Wizard: own staging server → ${on ? "on" : "off"}`);
                    setServerOn(on);
                    if (on && !labOn) setStagingPick("server");
                    if (on) {
                      setData((d) => {
                        if (!d.staging.host.includes("example.invalid") && !isLoopbackHost(d.staging.host)) return d;
                        return { ...d, staging: { ...d.staging, host: "", user: "", path: "", url: "" } };
                      });
                    }
                  }}
                  className="rounded border-slate-300"
                />
                <span className="block text-sm font-semibold text-slate-900 dark:text-white">My own server</span>
              </span>
              <span className="mt-0.5 block pl-6 text-xs text-slate-500">SSH host, user, path, and URL</span>
            </label>
          </div>
          {labOn && serverOn ? (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="text-slate-600 dark:text-slate-300">Staging uses</span>
              <button
                type="button"
                className={`rounded-lg border px-3 py-1.5 text-xs font-semibold ${
                  stagingPick === "lab"
                    ? "border-brand-600 bg-brand-50 text-brand-700"
                    : "border-slate-300 bg-white text-slate-800 dark:border-slate-600 dark:bg-slate-900"
                }`}
                onClick={() => setStagingPick("lab")}
              >
                Localhost lab
              </button>
              <button
                type="button"
                className={`rounded-lg border px-3 py-1.5 text-xs font-semibold ${
                  stagingPick === "server"
                    ? "border-brand-600 bg-brand-50 text-brand-700"
                    : "border-slate-300 bg-white text-slate-800 dark:border-slate-600 dark:bg-slate-900"
                }`}
                onClick={() => setStagingPick("server")}
              >
                My own server
              </button>
            </div>
          ) : null}
          {labOn ? (
            <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm text-slate-700 dark:border-slate-700 dark:bg-slate-900/40 dark:text-slate-200">
              <p>Localhost lab is a WordPress site on this computer, at {LOCALHOST_STAGING.url}.</p>
              <p>
                SSH is {LOCALHOST_STAGING.host}, port {LOCALHOST_STAGING.port}, user {LOCALHOST_STAGING.user}, path{" "}
                {LOCALHOST_STAGING.path}.
              </p>
              <p>
                Start it once from the project folder with{" "}
                <code className="rounded bg-white px-1 dark:bg-slate-900">./infra/lab-up.sh</code>. Save on the last
                step stores this connection.
              </p>
            </div>
          ) : null}
          {serverOn ? (
            <div className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-2">
                {(
                  [
                    ["host", "SSH host", "ssh.example.com"],
                    ["user", "SSH user", "deploy"],
                    ["path", "WordPress path", "/var/www/example"],
                    ["url", "Site URL", "https://staging.example.com"],
                  ] as const
                ).map(([key, label, hint]) => (
                  <label key={key} className="block">
                    <span className="text-xs font-medium text-slate-600 dark:text-slate-400">{label}</span>
                    <input
                      className={input}
                      value={data.staging[key]}
                      placeholder={hint}
                      onChange={(e) => patchRemote("staging", key, e.target.value)}
                    />
                  </label>
                ))}
                <label className="block">
                  <span className="text-xs font-medium text-slate-600 dark:text-slate-400">SSH port</span>
                  <input
                    className={input}
                    type="number"
                    min={1}
                    max={65535}
                    placeholder="22"
                    value={data.staging.port ?? ""}
                    onChange={(e) => patchRemotePort("staging", e.target.value)}
                  />
                </label>
                <label className="block">
                  <span className="text-xs font-medium text-slate-600 dark:text-slate-400">SSH key</span>
                  <input
                    className={input}
                    value={data.staging.identityFile ?? ""}
                    placeholder="~/.ssh/id_ed25519"
                    onChange={(e) => patchRemote("staging", "identityFile", e.target.value)}
                  />
                </label>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  disabled={!ownServerReady || Boolean(terminalRun?.running)}
                  className="rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-brand-700 disabled:cursor-not-allowed disabled:opacity-50"
                  onClick={() =>
                    void runTerminalCommand(buildSshTestCommand("staging"), "plain", "ssh_test", {
                      user: data.staging.user.trim(),
                      host: data.staging.host.trim(),
                      path: data.staging.path.trim(),
                      port: data.staging.port != null ? String(data.staging.port) : "",
                      identityFile: data.staging.identityFile?.trim() ?? "",
                      env: "staging",
                    })
                  }
                >
                  {terminalRun?.running ? "Checking…" : "Check connection"}
                </button>
                <p className="text-sm text-slate-600 dark:text-slate-300">
                  {pathVerified.staging
                    ? "Connected. The path is the WordPress root."
                    : ownServerReady
                      ? "Not checked yet."
                      : "Enter host, user, path, and URL, then check the connection."}
                </p>
              </div>
              <p className="text-sm text-slate-600 dark:text-slate-400">
                Save on the last step. Pull and push are on Sync.
              </p>
              <div className="space-y-3 rounded-lg border border-slate-200 p-4 dark:border-slate-700">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Database</h3>
                  <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
                    Fill this when the first push should install WordPress. Leave it empty if staging already has a database.
                  </p>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  {(
                    [
                      ["host", "Host"],
                      ["name", "Name"],
                      ["user", "User"],
                      ["password", "Password"],
                      ["prefix", "Table prefix"],
                    ] as const
                  ).map(([key, label]) => (
                    <label key={key} className="block">
                      <span className="text-xs font-medium text-slate-600 dark:text-slate-400">{label}</span>
                      <input
                        className={input}
                        type={key === "password" ? "password" : "text"}
                        placeholder={key === "prefix" ? "wp_" : ""}
                        value={String(
                          key === "prefix" ? (data.staging.db?.prefix ?? "") : (data.staging.db?.[key] ?? ""),
                        )}
                        onChange={(e) => patchRemoteDb("staging", key, e.target.value)}
                      />
                    </label>
                  ))}
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={dbSaveBusy}
                    className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-800 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
                    onClick={async () => {
                      setDbSaveBusy(true);
                      setDbSaveMessage(null);
                      try {
                        const saved = await saveStagingDbSecretsNow();
                        if (!saved.ok) {
                          setDbSaveMessage({ tone: "error", text: saved.error });
                          return;
                        }
                        setDbSaveMessage({ tone: "success", text: "Database saved on this computer." });
                      } finally {
                        setDbSaveBusy(false);
                      }
                    }}
                  >
                    {dbSaveBusy ? "Saving…" : "Save database"}
                  </button>
                  <button
                    type="button"
                    disabled={
                      dbCheckBusy ||
                      !data.staging.db?.host?.trim() ||
                      !data.staging.db?.name?.trim() ||
                      !data.staging.db?.user?.trim() ||
                      !data.staging.db?.password
                    }
                    className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-800 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
                    onClick={async () => {
                      const dbHost = data.staging.db?.host?.trim() || "";
                      const dbName = data.staging.db?.name?.trim() || "";
                      const dbUser = data.staging.db?.user?.trim() || "";
                      const dbPass = data.staging.db?.password || "";
                      const saved = await saveStagingDbSecretsNow();
                      if (!saved.ok) {
                        setDbCheckMessage({ tone: "error", text: saved.error });
                        return;
                      }
                      setDbCheckMessage(null);
                      setDbCheckBusy(true);
                      try {
                        const r = await checkStagingDbConnection({
                          host: dbHost,
                          name: dbName,
                          user: dbUser,
                          password: dbPass,
                          port: 3306,
                        });
                        setDbCheckMessage(
                          r.ok
                            ? { tone: "success", text: `Connected${r.database ? ` to ${r.database}` : ""}.` }
                            : { tone: "error", text: r.detail ? `${r.error} — ${r.detail}` : r.error },
                        );
                      } finally {
                        setDbCheckBusy(false);
                      }
                    }}
                  >
                    {dbCheckBusy ? "Checking…" : "Check database"}
                  </button>
                </div>
                {dbSaveMessage && (
                  <p className={dbSaveMessage.tone === "success" ? "text-sm text-emerald-700 dark:text-emerald-300" : "text-sm text-red-700 dark:text-red-300"}>
                    {dbSaveMessage.text}
                  </p>
                )}
                {dbCheckMessage && (
                  <p className={dbCheckMessage.tone === "success" ? "text-sm text-emerald-700 dark:text-emerald-300" : "text-sm text-red-700 dark:text-red-300"}>
                    {dbCheckMessage.text}
                  </p>
                )}
              </div>
            </div>
          ) : null}
          <details className="rounded-lg border border-slate-200 p-3 dark:border-slate-700">
            <summary className="cursor-pointer text-sm font-medium text-slate-800 dark:text-slate-100">
              Password protection
            </summary>
            <div className="mt-3">{stagingPasswordFields}</div>
          </details>
        </div>
      )}

      {surface === "tools" && (
        <details open className="rounded-lg border border-slate-200 p-3 dark:border-slate-700">
          <summary className="cursor-pointer text-sm font-medium text-slate-800 dark:text-slate-100">
            DNS provider (Simply.com)
          </summary>
          <div className="mt-3 space-y-4">
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={useProviderIntegration}
              onChange={(e) => {
                const v = e.target.checked;
                logAdmin("info", `Wizard: Simply.com block → ${v ? "on" : "off"}`);
                setUseProviderIntegration(v);
                if (!v) setData((d) => ({ ...d, simply: undefined }));
              }}
              className="rounded border-slate-300"
            />
            Enable optional provider integration (account + optional API key). Key is saved to host{" "}
            <code className="rounded bg-slate-100 px-1 dark:bg-slate-800">docker/.env</code> as{" "}
            <code className="rounded bg-slate-100 px-1 dark:bg-slate-800">WPDEV_SIMPLY_API_KEY</code>, not in wp-dev.config.json.
          </label>
          {useProviderIntegration && (
            <div className="space-y-3">
              <label className="block">
                <span className="text-xs font-medium text-slate-600 dark:text-slate-400">provider.account (optional)</span>
                <input
                  className={input}
                  placeholder="Provider account id (e.g. S123456)"
                  value={data.simply?.account ?? ""}
                  onChange={(e) =>
                    setData((d) => ({
                      ...d,
                      simply: e.target.value.trim() ? { account: e.target.value.trim().toUpperCase() } : undefined,
                    }))
                  }
                />
              </label>
              <label className="block">
                <span className="text-xs font-medium text-slate-600 dark:text-slate-400">
                  Provider API key (optional; saved to docker/.env on Save)
                </span>
                <input
                  className={input}
                  type="password"
                  autoComplete="off"
                  placeholder="Leave empty to keep existing key on server"
                  value={providerApiKey}
                  onChange={(e) => setProviderApiKey(e.target.value)}
                />
              </label>
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-900/50 dark:text-slate-200">
                Server key status:{" "}
                {providerKeyPresent === null ? "unknown" : providerKeyPresent ? "present" : "missing"}.
                {" "}
                {providerKeyPresent === false ? "Save API key below, then verify." : "You can verify API access now."}
              </div>
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100">
                <strong>Manual setup required:</strong> do staging setup in your hosting control panel.
                <ol className="mt-2 list-inside list-decimal space-y-1">
                  <li>Create/verify subdomain (for example <code className="rounded bg-amber-100 px-1 dark:bg-amber-900">staging.example.com</code>).</li>
                  <li>Map subdomain to the correct folder (for example <code className="rounded bg-amber-100 px-1 dark:bg-amber-900">/staging</code>).</li>
                  <li>Issue/verify SSL certificate for the staging hostname.</li>
                  <li>Set <code className="rounded bg-amber-100 px-1 dark:bg-amber-900">staging.url</code> in wizard to that HTTPS hostname.</li>
                </ol>
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={providerKeySaveBusy}
                  className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
                  onClick={async () => {
                    setProviderKeySaveBusy(true);
                    setProviderKeySaveMessage(null);
                    try {
                      const saved = await saveSimplyKeyNow();
                      if (!saved.ok) {
                        setProviderKeySaveMessage({
                          tone: "error",
                          text: `Could not save provider API key: ${saved.error}`,
                        });
                        return;
                      }
                      setProviderApiKey("");
                      setProviderKeySaveMessage({
                        tone: "success",
                        text: "Saved provider API key to local docker/.env (gitignored).",
                      });
                    } finally {
                      setProviderKeySaveBusy(false);
                    }
                  }}
                >
                  {providerKeySaveBusy ? "Saving key..." : "Save provider API key locally"}
                </button>
                <button
                  type="button"
                  disabled={providerApiTestBusy}
                  className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
                  onClick={async () => {
                    setProviderApiTestBusy(true);
                    try {
                      const r = await verifySimplyApi({
                        account: data.simply?.account?.trim() || undefined,
                        apiKey: providerApiKey.trim() || undefined,
                      });
                      if (r.ok) {
                        setAlert({
                          tone: "success",
                          text: `Provider API verified (HTTP ${r.status}).`,
                        });
                        return;
                      }
                      const detail = r.detail ? `\n${r.detail}` : "";
                      setAlert({
                        tone: "error",
                        text: `Provider API verify failed: ${r.error}${detail}`,
                      });
                    } finally {
                      setProviderApiTestBusy(false);
                    }
                  }}
                >
                  {providerApiTestBusy ? "Verifying..." : "Verify provider API now"}
                </button>
                <button
                  type="button"
                  className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-100 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
                  onClick={() => void refreshSimplyStatus()}
                >
                  Refresh key status
                </button>
                <a
                  href="https://www.simply.com/en/controlpanel"
                  target="_blank"
                  rel="noreferrer"
                  className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-100 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
                >
                  Open hosting control panel
                </a>
              </div>
              {providerKeySaveMessage && (
                <div
                  className={`rounded border px-3 py-2 text-xs ${
                    providerKeySaveMessage.tone === "success"
                      ? "border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-100"
                      : "border-red-200 bg-red-50 text-red-900 dark:border-red-900 dark:bg-red-950/40 dark:text-red-100"
                  }`}
                >
                  {providerKeySaveMessage.text}
                </div>
              )}
            </div>
          )}
          </div>
        </details>
      )}

      {surface === "setup" && step === 3 && (
        <div className="space-y-4">
          <div>
            <h2 className="text-lg font-semibold text-slate-900 dark:text-white">First backup</h2>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
              Take a real backup (DB + files) before you rely on Staging. This is{" "}
              <strong>not</strong> a full-site push. Day-to-day copies use Sync, with Theme files selected.
            </p>
          </div>
          {!canRun ? (
            <p className="text-sm text-amber-800 dark:text-amber-200">{runnerMessage}</p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={!canRun || Boolean(terminalRun?.running)}
              className="rounded-lg bg-brand-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
              onClick={() =>
                void runTerminalCommand(
                  "npm run wp-dev -- backup local --files",
                  "plain",
                  "backup_create",
                  { env: "local", kind: "full" },
                )
              }
            >
              Backup Dev (full)
            </button>
            {hasStagingServer ? (
              <button
                type="button"
                disabled={!canRun || Boolean(terminalRun?.running)}
                className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-semibold dark:border-slate-600 disabled:opacity-50"
                onClick={() =>
                  void runTerminalCommand(
                    "npm run wp-dev -- backup staging --files",
                    "plain",
                    "backup_create",
                    { env: "staging", kind: "full" },
                  )
                }
              >
                Backup Staging (full)
              </button>
            ) : null}
          </div>
          <p className="text-xs text-slate-500">
            Save config on earlier steps if SSH changed. Full-site push/pull lives under the Sync tab
            (marked Destructive) — not here.
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={onSave}
              disabled={saving || !!saveBlocked}
              title={saveBlocked || undefined}
              className="rounded-lg border border-slate-200 px-4 py-2 text-sm dark:border-slate-600 disabled:opacity-50"
            >
              {saving ? "Saving…" : saveBlocked ? "Save blocked" : "Save environment"}
            </button>
          </div>
        </div>
      )}

      {surface === "setup" && step === 4 && (
        <div className="space-y-4">
          <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-sm dark:border-emerald-900 dark:bg-emerald-950/40">
            <p className="font-semibold text-emerald-900 dark:text-emerald-100">Next steps</p>
            {workflow === "pull" && !localStatus?.hasSyncedContent && (
              <ol className="mt-2 list-inside list-decimal space-y-1 text-emerald-900 dark:text-emerald-100">
                <li>Open Sync and pull Production or Staging onto this computer.</li>
                <li>When the pull finishes, open Localhost below to verify the site.</li>
                <li>Backups are on the Backup tab. Theme files are under Advanced.</li>
              </ol>
            )}
            {workflow === "local-only" && !localStatus?.wpInstalled && (
              <ol className="mt-2 list-inside list-decimal space-y-1 text-emerald-900 dark:text-emerald-100">
                <li>Open the WordPress installer link below and complete setup.</li>
                <li>Return here anytime for pull/push commands and backups.</li>
              </ol>
            )}
            {localStatus?.hasSyncedContent && localStatus.wpInstalled && (
              <p className="mt-2 text-emerald-900 dark:text-emerald-100">
                Your local site looks ready. Open the links below to verify staging and production.
              </p>
            )}
          </div>
          <p className="text-sm text-slate-600 dark:text-slate-400">
            Open these links to verify your environment after save/sync.
          </p>
          <div className="grid gap-3">
            <a
              href={adminSelfLink}
              className="rounded-lg border-2 border-brand-500 bg-brand-50 px-4 py-3 text-sm font-medium text-brand-900 dark:border-brand-600 dark:bg-brand-950/40 dark:text-brand-100"
            >
              wp-dev admin (this wizard): {adminSelfLink}
            </a>
            {installLink && !localStatus?.wpInstalled && (
              <a
                href={installLink}
                target="_blank"
                rel="noreferrer"
                className="rounded-lg border border-slate-200 bg-white px-4 py-3 text-sm dark:border-slate-700 dark:bg-slate-900"
              >
                WordPress installer: {installLink}
              </a>
            )}
            <a
              href={localLink || "#"}
              target="_blank"
              rel="noreferrer"
              className="rounded-lg border border-slate-200 bg-white px-4 py-3 text-sm dark:border-slate-700 dark:bg-slate-900"
            >
              Localhost: {localLink || "Not set"}
            </a>
            <a
              href={stagingLink || "#"}
              target="_blank"
              rel="noreferrer"
              className="rounded-lg border border-slate-200 bg-white px-4 py-3 text-sm dark:border-slate-700 dark:bg-slate-900"
            >
              Staging: {stagingLink || "Not set"}
            </a>
            <a
              href={productionLink || "#"}
              target="_blank"
              rel="noreferrer"
              className="rounded-lg border border-slate-200 bg-white px-4 py-3 text-sm dark:border-slate-700 dark:bg-slate-900"
            >
              Production: {productionLink || "Not set"}
            </a>
          </div>
        </div>
      )}

      {surface === "setup" && (
      <div className="flex justify-between border-t border-slate-100 pt-4 dark:border-slate-800">
        <button
          type="button"
          disabled={step === 0}
          onClick={goPrev}
          className="text-sm text-slate-600 hover:text-slate-900 disabled:opacity-40 dark:text-slate-400"
        >
          ← Previous
        </button>
        <button
          type="button"
          disabled={step === STEP_LABELS.length - 1}
          onClick={goNext}
          className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white"
        >
          {step === STEP_LABELS.length - 1 ? "Finish" : "Next →"}
        </button>
      </div>
      )}
    </div>
  );
}

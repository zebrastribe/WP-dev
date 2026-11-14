import { useEffect, useMemo, useState } from "react";
import {
  JobProgressPanel,
  SyncTab,
  createLocalAdapter,
  loadLocalStatus,
  loadWpDevConfig,
  logAdmin,
  syncActionsForRoute,
  themeActionsForRoute,
  useRunnerJob,
  useRunnerSecrets,
} from "@wpdev/web-host";
import {
  ENV_LABEL,
  LOCAL_SYNC_ROUTES,
  type SyncRouteId,
  type SyncScopePreset,
} from "../adapter/types";
import { stagingTargetLine } from "../EnvPills";
import { LockedGate } from "../LockedGate";
import { secondaryAccentButtonClass } from "../uiClasses";

type Scope = Extract<SyncScopePreset, "theme_only" | "full">;

const FULL_HINT: Partial<Record<SyncRouteId, string>> = {
  dev_to_staging: "Files and database → Staging",
  staging_to_dev: "Files and database → Local",
  production_to_dev: "Files and database → Local",
};

const SITE_ROUTE_IDS: SyncRouteId[] = ["staging_to_dev", "production_to_dev", "dev_to_staging"];

function hostNotReady(host: string): boolean {
  const value = host.trim().toLowerCase();
  return value === "" || value.endsWith(".invalid");
}

/**
 * Primary Sync: scope first (theme-only default), then route → preview → start.
 * Theme-only maps to `push/pull theme` — never the database.
 */
export function SyncPage({ mode = "site" }: { mode?: "site" | "theme" } = {}) {
  const { canRun } = useRunnerSecrets("Unlock admin to sync between environments.");
  const { job, run, cancel, outputRef, reset, isRunning } = useRunnerJob("sync", canRun);
  const adapter = useMemo(() => createLocalAdapter(run), [run]);

  const [scope, setScope] = useState<Scope>("theme_only");
  const [routeId, setRouteId] = useState<SyncRouteId>("dev_to_staging");
  const [previewKey, setPreviewKey] = useState<string | null>(null);
  const [themeSlug, setThemeSlug] = useState<string | null>(null);
  const [themeName, setThemeName] = useState<string | null>(null);
  const [themeBuilds, setThemeBuilds] = useState(false);
  const [remoteMeta, setRemoteMeta] = useState<{
    staging: { host: string; url: string };
    production: { host: string; url: string };
  }>({
    staging: { host: "", url: "" },
    production: { host: "", url: "" },
  });

  const primaryRoutes = LOCAL_SYNC_ROUTES.filter((r) => r.primary && !r.hostedOnly);

  /** Theme-only also allows Dev → Production (safe files-only path). */
  const themePushTargets = [
    { id: "dev_to_staging" as const, label: "Local → Staging", dest: "staging" as const },
    { id: "dev_to_production" as const, label: "Local → Production", dest: "production" as const },
  ];
  const themePullTargets = [
    { id: "staging_to_dev" as const, label: "Staging → Local", env: "staging" as const },
    { id: "production_to_dev" as const, label: "Production → Local", env: "production" as const },
  ];

  const [themeTarget, setThemeTarget] = useState<"dev_to_staging" | "dev_to_production">(
    "dev_to_staging",
  );
  const [themePullId, setThemePullId] = useState<"staging_to_dev" | "production_to_dev" | null>(
    null,
  );

  const route = LOCAL_SYNC_ROUTES.find((r) => r.id === routeId) ?? primaryRoutes[0]!;
  const themePush = themePushTargets.find((t) => t.id === themeTarget)!;
  const themePull = themePullTargets.find((t) => t.id === themePullId);
  const themeDirection: "push" | "pull" = themePull ? "pull" : "push";
  const themeEnv = themePull ? themePull.env : themePush.dest;
  const themeLabel = themePull ? themePull.label : themePush.label;

  /** Route identity for preview gating (exclude build flag — preview is dry-run without build). */
  const selectionKey =
    scope === "theme_only" ? `theme:${themeDirection}:${themeEnv}` : `full:${routeId}`;

  useEffect(() => {
    setPreviewKey(null);
  }, [selectionKey]);

  // Reload when admin unlocks — a mount-time load can 403 before the session cookie exists
  // and leave staging.host empty until a full page reload.
  useEffect(() => {
    if (!canRun) return;
    let cancelled = false;
    void (async () => {
      const [cfg, status] = await Promise.all([loadWpDevConfig(), loadLocalStatus()]);
      if (cancelled) return;
      if (status.ok && status.theme?.slug) {
        setThemeSlug(status.theme.slug);
        setThemeName(status.theme.name || status.theme.slug);
        setThemeBuilds(status.theme.builds === true);
      } else if (cfg) {
        const local = cfg.local as { themeSlug?: string; themePath?: string } | undefined;
        const slug =
          local?.themeSlug?.trim() ||
          local?.themePath?.trim().replace(/\/$/, "").split("/").pop() ||
          "agency-starter";
        setThemeSlug(slug);
        setThemeName(slug);
      }
      if (!cfg) return;
      const staging = cfg.staging as { host?: string; url?: string } | undefined;
      const production = cfg.production as { host?: string; url?: string } | undefined;
      setRemoteMeta({
        staging: { host: String(staging?.host ?? "").trim(), url: String(staging?.url ?? "").trim() },
        production: {
          host: String(production?.host ?? "").trim(),
          url: String(production?.url ?? "").trim(),
        },
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [canRun]);

  const selectFullRoute = (id: SyncRouteId) => {
    const next = LOCAL_SYNC_ROUTES.find((r) => r.id === id);
    if (next?.hostedOnly) return;
    setRouteId(id);
  };

  const runSync = async (dryRun: boolean) => {
    const keyAtStart = selectionKey;

    if (scope === "theme_only") {
      const themeHost =
        themeEnv === "production" ? remoteMeta.production.host : remoteMeta.staging.host;
      if (hostNotReady(themeHost)) {
        const label = themeEnv === "production" ? "Production" : "Staging";
        window.alert(`${label} is not set up yet.`);
        return;
      }
      const action = themeActionsForRoute(themeDirection, dryRun);
      const slugNote = themeSlug ? ` (${themeSlug})` : "";
      const label = `${dryRun ? "Preview: " : ""}Theme ${themeLabel}${slugNote}`;
      if (!dryRun && themeEnv === "production" && themeDirection === "push") {
        if (
          !window.confirm(
            `Push theme files${slugNote} to Production?\n\n` +
              "This uses local.themePath / themeSlug from config (not necessarily the WP active theme).\n" +
              "Database and uploads will NOT change.",
          )
        ) {
          return;
        }
      }
      if (!dryRun && themeDirection === "pull") {
        if (
          !window.confirm(
            `Pull theme${slugNote} from ${ENV_LABEL[themeEnv === "staging" ? "staging" : "production"]} into Local?\n\nLocal theme files will be overwritten.`,
          )
        ) {
          return;
        }
      }
      logAdmin("info", "SyncPage: theme", label);
      const themeArgs: Record<string, string> = {
        env: themeEnv,
        // Build on preview too so Start ships the same tree.
        ...(themeDirection === "push" && themeBuilds ? { build: "1" } : {}),
      };
      if (!dryRun && themeDirection === "push" && themeEnv === "production") {
        themeArgs.confirm = "SYNC_PRODUCTION";
      }
      if (!dryRun && themeDirection === "push" && themeEnv === "staging") {
        themeArgs.confirm = remoteMeta.staging.host || "staging";
      }
      const result = await adapter.runJob(action, themeArgs, label, "sync");
      if (dryRun) setPreviewKey(result.ok ? keyAtStart : null);
      return;
    }

    if (route.hostedOnly) return;
    const runnerEnv = route.runnerEnv;
    const meta =
      runnerEnv === "production"
        ? remoteMeta.production
        : runnerEnv === "staging"
          ? remoteMeta.staging
          : { host: "", url: "" };
    if (hostNotReady(meta.host)) {
      const label = runnerEnv === "production" ? "Production" : "Staging";
      window.alert(`${label} is not set up yet.`);
      return;
    }
      if (!dryRun) {
      if (route.destination === "production") return;
      const hostLine = meta.host ? `SSH host: ${meta.host}` : "SSH host: (not set in config)";
      const urlLine = meta.url ? `URL: ${meta.url}` : "";
      if (
        !window.confirm(
          `FULL SITE sync ${route.label}.\n\n${hostLine}${urlLine ? `\n${urlLine}` : ""}\n\nThis replaces ${ENV_LABEL[route.destination]} files AND database. Continue?`,
        )
      ) {
        return;
      }
      if (runnerEnv === "staging" && !meta.host) {
        window.alert("Set staging.host in config (Setup) before full-site sync.");
        return;
      }
    }

    const action = syncActionsForRoute(route.direction, dryRun);
    const label = `${dryRun ? "Preview: " : ""}Full site ${route.label}`;
    logAdmin("info", "SyncPage: full", label);
    const args: Record<string, string> = { env: route.runnerEnv };
    if (!dryRun && route.runnerEnv === "production") {
      args.confirm = "SYNC_PRODUCTION";
    }
    if (!dryRun && route.runnerEnv === "staging") {
      args.confirm = remoteMeta.staging.host;
    }
    const result = await adapter.runJob(action, args, label, "sync");
    if (dryRun) setPreviewKey(result.ok ? keyAtStart : null);
  };

  // Theme-only is the safe lane — Start does not require Preview. Full-site still does.
  const previewDone = previewKey === selectionKey;
  const activeRemoteEnv = scope === "theme_only" ? themeEnv : route.runnerEnv;
  const selectedHost =
    activeRemoteEnv === "production" ? remoteMeta.production.host : remoteMeta.staging.host;
  const selectedNotReady =
    (activeRemoteEnv === "staging" || activeRemoteEnv === "production") &&
    hostNotReady(selectedHost);
  const canStart =
    canRun &&
    !isRunning &&
    (scope === "theme_only" || !route.hostedOnly) &&
    (scope === "theme_only" || previewDone) &&
    !selectedNotReady;

  const siteRoutes = SITE_ROUTE_IDS.map(
    (id) => LOCAL_SYNC_ROUTES.find((route) => route.id === id)!,
  );

  const directionClass = (selected: boolean) =>
    `min-w-[11rem] rounded-xl border px-3 py-2.5 text-left ${
      selected
        ? "border-brand-600 bg-brand-50 shadow-sm dark:bg-brand-950/40"
        : "border-slate-200 bg-white hover:border-slate-300 dark:border-slate-700 dark:bg-slate-900"
    }`;

  const themeLabelText =
    themeName && themeSlug && themeName !== themeSlug
      ? `${themeName} (${themeSlug})`
      : themeSlug ?? themeName ?? "…";

  const outRoutes =
    scope === "theme_only"
      ? themePushTargets.map((item) => ({
          id: item.id,
          label: item.label,
          hint: "Theme files",
          selected: !themePull && themeTarget === item.id,
          onClick: () => {
            setScope("theme_only");
            setThemeTarget(item.id);
            setThemePullId(null);
          },
        }))
      : siteRoutes
          .filter((item) => item.direction === "push")
          .map((item) => ({
            id: item.id,
            label: item.label,
            hint: FULL_HINT[item.id] ?? "Files and database",
            selected: routeId === item.id,
            disabled: false,
            onClick: () => {
              setScope("full");
              selectFullRoute(item.id);
            },
          }))
          .concat([
            {
              id: "dev_to_production" as SyncRouteId,
              label: "Local → Production",
              hint: "Full-site push to Production is locked. Use Theme files.",
              selected: false,
              disabled: true,
              onClick: () => {},
            },
          ]);

  const inRoutes =
    scope === "theme_only"
      ? themePullTargets.map((item) => ({
          id: item.id,
          label: item.label,
          hint: "Theme files",
          selected: themePullId === item.id,
          onClick: () => {
            setScope("theme_only");
            setThemePullId(item.id);
          },
        }))
      : siteRoutes
          .filter((item) => item.direction === "pull")
          .map((item) => ({
            id: item.id,
            label: item.label,
            hint: FULL_HINT[item.id] ?? "Files and database",
            selected: routeId === item.id,
            onClick: () => {
              setScope("full");
              selectFullRoute(item.id);
            },
          }));

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">Sync</h1>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          Choose what to copy, then the direction, then run it.
        </p>
      </div>

      {mode !== "theme" ? (
        <section className="space-y-2" aria-labelledby="sync-what">
          <h2 id="sync-what" className="text-xs font-bold uppercase tracking-wide text-slate-500">
            1. What
          </h2>
          <div className="grid gap-2 sm:grid-cols-2">
            <button
              type="button"
              onClick={() => setScope("theme_only")}
              className={`rounded-xl border px-4 py-3 text-left ${
                scope === "theme_only"
                  ? "border-emerald-500 bg-emerald-50 dark:bg-emerald-950/30"
                  : "border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900"
              }`}
            >
              <span className="block text-sm font-semibold text-slate-900 dark:text-white">
                Theme files
                <span className="ml-2 text-[10px] font-semibold uppercase tracking-wide text-emerald-700">
                  Safe
                </span>
              </span>
              <span className="mt-1 block text-xs text-slate-600 dark:text-slate-400">
                CSS and JS for this theme. Plugins, media, and the database stay put.
              </span>
            </button>
            <button
              type="button"
              onClick={() => setScope("full")}
              className={`rounded-xl border px-4 py-3 text-left ${
                scope === "full"
                  ? "border-amber-500 bg-amber-50 dark:bg-amber-950/30"
                  : "border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900"
              }`}
            >
              <span className="block text-sm font-semibold text-slate-900 dark:text-white">
                Full site
                <span className="ml-2 text-[10px] font-semibold uppercase tracking-wide text-amber-700">
                  Writes the database
                </span>
              </span>
              <span className="mt-1 block text-xs text-slate-600 dark:text-slate-400">
                Files and the database are made to match. Production can be copied here, not pushed as a whole site.
              </span>
            </button>
          </div>
        </section>
      ) : null}

      <section className="space-y-3" aria-labelledby="sync-direction">
        <h2 id="sync-direction" className="text-xs font-bold uppercase tracking-wide text-slate-500">
          {mode === "theme" ? "1. Direction" : "2. Direction"}
        </h2>
        {outRoutes.length > 0 ? (
          <div className="space-y-2">
            <p className="text-xs font-medium text-slate-600 dark:text-slate-400">From Local</p>
            <div className="flex flex-wrap gap-2">
              {outRoutes.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  disabled={"disabled" in item && item.disabled}
                  title={"disabled" in item && item.disabled ? item.hint : undefined}
                  onClick={item.onClick}
                  className={
                    "disabled" in item && item.disabled
                      ? "min-w-[11rem] cursor-not-allowed rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-left opacity-70"
                      : directionClass(item.selected)
                  }
                >
                  <span
                    className={`block text-sm font-semibold ${
                      item.selected ? "text-brand-700" : "text-slate-900 dark:text-white"
                    }`}
                  >
                    {item.label}
                  </span>
                  <span className="mt-0.5 block text-xs text-slate-500">{item.hint}</span>
                </button>
              ))}
            </div>
          </div>
        ) : null}
        {inRoutes.length > 0 ? (
          <div className="space-y-2">
            <p className="text-xs font-medium text-slate-600 dark:text-slate-400">Into Local</p>
            <div className="flex flex-wrap gap-2">
              {inRoutes.map((item) => (
                <button key={item.id} type="button" onClick={item.onClick} className={directionClass(item.selected)}>
                  <span
                    className={`block text-sm font-semibold ${
                      item.selected ? "text-brand-700" : "text-slate-900 dark:text-white"
                    }`}
                  >
                    {item.label}
                  </span>
                  <span className="mt-0.5 block text-xs text-slate-500">{item.hint}</span>
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </section>

      {scope === "full" ? (
        <details className="rounded-lg border border-slate-200 p-4 dark:border-slate-700">
          <summary className="cursor-pointer text-sm font-semibold text-slate-900 dark:text-white">
            Which files a full sync copies
          </summary>
          <div className="mt-3">
            <SyncTab rulesOnly />
          </div>
        </details>
      ) : null}

      <LockedGate message="Unlock admin to run preview and sync.">
        <section className="space-y-3" aria-labelledby="sync-run">
          <h2 id="sync-run" className="text-xs font-bold uppercase tracking-wide text-slate-500">
            {mode === "theme" ? "2. Run" : "3. Run"}
          </h2>
          <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-900">
            <p className="text-sm font-semibold text-slate-900 dark:text-white">
              {scope === "theme_only" ? `Theme ${themeLabel}` : route.label}
              {scope === "theme_only" ? (
                <span className="ml-2 font-normal text-slate-600 dark:text-slate-300">
                  · {themeLabelText}
                </span>
              ) : null}
            </p>
            {selectedNotReady ? (
              <p className="text-sm text-slate-600 dark:text-slate-300">
                {activeRemoteEnv === "production"
                  ? "Production is not set up yet."
                  : stagingTargetLine(selectedHost)}
              </p>
            ) : scope === "theme_only" ? (
              <p className="text-sm text-slate-600 dark:text-slate-300">
                {activeRemoteEnv === "staging" && stagingTargetLine(selectedHost) ? (
                  <>
                    {stagingTargetLine(selectedHost)}{" "}
                  </>
                ) : null}
                Updates theme files on{" "}
                <strong>
                  {themeDirection === "push"
                    ? ENV_LABEL[themeEnv === "staging" ? "staging" : "production"]
                    : "Local"}
                </strong>
                . Database and uploads stay untouched.
              </p>
            ) : (
              <p className="text-sm text-amber-900 dark:text-amber-200">
                {activeRemoteEnv === "staging" && stagingTargetLine(selectedHost)
                  ? `${stagingTargetLine(selectedHost)} `
                  : ""}
                This replaces the files and the database on <strong>{ENV_LABEL[route.destination]}</strong>.
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={!canRun || isRunning || selectedNotReady}
                className={`${secondaryAccentButtonClass} rounded-lg px-4 py-2 text-sm disabled:opacity-50`}
                onClick={() => void runSync(true)}
              >
                Preview changes
              </button>
              <button
                type="button"
                disabled={!canStart}
                className={`rounded-lg px-4 py-2 text-sm font-semibold text-white disabled:opacity-50 ${
                  scope === "theme_only" ? "bg-brand-600" : "bg-amber-600"
                }`}
                onClick={() => void runSync(false)}
                title={
                  !canStart
                    ? scope === "full" && !previewDone
                      ? "Run Preview first"
                      : "Unlock admin or wait for the current job"
                    : undefined
                }
              >
                {scope === "theme_only" ? "Start theme sync" : "Start full-site sync"}
              </button>
            </div>
            {previewDone ? (
              <p className="text-xs text-emerald-700 dark:text-emerald-300">
                Preview complete for this route.
                {scope === "full" ? " Preview is files only; Start still replaces the database." : ""}
              </p>
            ) : scope === "full" ? (
              <p className="text-xs text-amber-700 dark:text-amber-300">
                Run Preview once. Start stays locked until it finishes.
              </p>
            ) : (
              <p className="text-xs text-slate-500">Preview is optional for theme files.</p>
            )}
          </div>
        </section>

        <JobProgressPanel
          job={job}
          outputRef={outputRef}
          onStop={isRunning ? () => void cancel() : undefined}
        />
        {job.phase !== "idle" && job.phase !== "running" ? (
          <button type="button" className="mt-2 text-xs text-slate-500 underline" onClick={reset}>
            Clear log
          </button>
        ) : null}

      </LockedGate>
    </div>
  );
}

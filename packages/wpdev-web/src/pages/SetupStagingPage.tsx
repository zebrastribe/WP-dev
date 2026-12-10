import { useEffect, useState } from "react";
import { PhpVersionsPanel, Wizard, loadWpDevConfig } from "@wpdev/web-host";
import { LockedGate } from "../LockedGate";

type Remote = { host?: string; user?: string; port?: number; url?: string };
type LocalCfg = { url?: string; path?: string };

function readyHost(host: string | undefined): boolean {
  const value = (host ?? "").trim().toLowerCase();
  return value !== "" && !value.endsWith(".invalid");
}

function hostLine(row: Remote | undefined, empty: string): string {
  if (!readyHost(row?.host)) return empty;
  const port = row?.port && row.port !== 22 ? `:${row.port}` : "";
  return `${row?.user ? `${row.user}@` : ""}${row?.host}${port}`;
}

/**
 * Environments: knife-tip first-run (SSH + domains/ports), then cards for Local / Staging / Production.
 */
export function SetupStagingPage() {
  const [cfg, setCfg] = useState<Record<string, unknown> | null>(null);
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    let stop = false;
    void loadWpDevConfig().then((loaded) => {
      if (!stop) setCfg(loaded);
    });
    return () => {
      stop = true;
    };
  }, [editing]);

  const local = cfg?.local as LocalCfg | undefined;
  const staging = cfg?.staging as Remote | undefined;
  const production = cfg?.production as Remote | undefined;
  const configured = Boolean(
    readyHost(staging?.host) || readyHost(production?.host),
  );
  const showWizard = !configured || editing;

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">Environments</h1>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          Add SSH access and site URLs. Then Backup and Sync work.
        </p>
      </div>
      <LockedGate message="Starting admin session…">
        {configured && !editing ? (
          <div className="grid gap-3 lg:grid-cols-3">
            <article className="space-y-2 rounded-xl border border-slate-200 p-4 dark:border-slate-700">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Local</h2>
              <p className="break-all text-sm text-slate-600 dark:text-slate-300">
                {local?.url?.trim() || "No local URL saved yet."}
              </p>
            </article>
            <article className="space-y-2 rounded-xl border border-slate-200 p-4 dark:border-slate-700">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Staging</h2>
              <p className="break-all text-sm text-slate-600 dark:text-slate-300">
                {hostLine(staging, "Staging is not set up yet.")}
              </p>
              {staging?.url?.trim() ? (
                <p className="break-all text-xs text-slate-500">{staging.url}</p>
              ) : null}
            </article>
            <article className="space-y-2 rounded-xl border border-slate-200 p-4 dark:border-slate-700">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Production</h2>
              <p className="break-all text-sm text-slate-600 dark:text-slate-300">
                {hostLine(production, "Production is not set up yet.")}
              </p>
              {production?.url?.trim() ? (
                <p className="break-all text-xs text-slate-500">{production.url}</p>
              ) : null}
            </article>
          </div>
        ) : null}
        {showWizard ? <Wizard /> : null}
        {configured ? (
          <button
            type="button"
            className="text-sm font-semibold text-brand-700"
            onClick={() => setEditing((value) => !value)}
          >
            {editing ? "Back to environment cards" : "Edit connections"}
          </button>
        ) : null}
        <section className="space-y-3 rounded-xl border border-slate-200 p-4 dark:border-slate-700">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white">PHP</h2>
          <p className="text-sm text-slate-600 dark:text-slate-400">
            Detected for Local, Staging, and Production. Change a version only when you mean to.
          </p>
          <PhpVersionsPanel />
        </section>
      </LockedGate>
    </div>
  );
}

import { useCallback, useEffect, useState } from "react";
import { getTerminalJobStatus, runTerminalAction } from "./api";
import { useRunnerSecrets } from "./useRunnerSecrets";

/** Preview may unlock Update only when the dry-run finished and git pull can run. */
export function previewAllowsUpdate(exitCode: number | null | undefined, output: string): boolean {
  if (exitCode !== 0) return false;
  return !output.includes("Not a git repository");
}

type UpdatePreflightJson = {
  preflight: {
    isGitRepo: boolean;
    upstream: string | null;
    dirtyCount: number;
    untrackedCount: number;
    commitsAhead: number | null;
    commitsBehind: number | null;
    forkWorkflowRecommended: boolean;
    warnings: string[];
    info?: string[];
  };
  wordpressSafe: boolean;
};

function parsePreflightJson(output: string): UpdatePreflightJson | null {
  const start = output.indexOf("{");
  if (start < 0) return null;
  try {
    return JSON.parse(output.slice(start)) as UpdatePreflightJson;
  } catch {
    return null;
  }
}

export function UpdateTab() {
  const { runnerReady, runnerMessage, canRun } = useRunnerSecrets(
    "Host runner not ready",
  );
  const [rebuildAdmin, setRebuildAdmin] = useState(true);
  const [restartStack, setRestartStack] = useState(true);
  const [busy, setBusy] = useState(false);
  const [output, setOutput] = useState("");
  const [previewOk, setPreviewOk] = useState(false);
  const [preflight, setPreflight] = useState<UpdatePreflightJson["preflight"] | null>(null);

  const refreshPreflight = useCallback(async () => {
    if (!canRun) return;
    const started = await runTerminalAction("wpdev_update_preflight", {}, "sync");
    if (!started.ok) return;
    for (let i = 0; i < 60; i += 1) {
      const st = await getTerminalJobStatus(started.jobId, "sync");
      if (!st.ok || st.status === "done") {
        if (st.ok && st.output) {
          const parsed = parsePreflightJson(st.output);
          if (parsed?.preflight) setPreflight(parsed.preflight);
        }
        return;
      }
      await new Promise((r) => window.setTimeout(r, 500));
    }
  }, [canRun]);

  useEffect(() => {
    if (canRun) void refreshPreflight();
  }, [canRun, refreshPreflight]);

  const runUpdate = useCallback(
    async (dryRun: boolean) => {
      if (!canRun) {
        setOutput("Runner is not ready yet.");
        return;
      }
      if (!dryRun) {
        if (!previewOk) {
          setOutput("Run Preview steps first (dry run must succeed), then Update.");
          return;
        }
        if (restartStack) {
          const ok = window.confirm(
            "Restart local Docker after update? The admin page will disconnect until the stack is back up.",
          );
          if (!ok) return;
        } else {
          const ok = window.confirm("Apply update now? (wordpress/ site files are not replaced.)");
          if (!ok) return;
        }
      }
      setBusy(true);
      setOutput(dryRun ? "Planning update…\n" : "Updating wp-dev…\n");
      try {
        const started = await runTerminalAction(
          "wpdev_update",
          {
            admin: rebuildAdmin ? "1" : "0",
            restart: restartStack ? "1" : "0",
            dry_run: dryRun ? "1" : "0",
          },
          "sync",
        );
        if (!started.ok) {
          setOutput(`Runner error: ${started.error}`);
          if (dryRun) setPreviewOk(false);
          return;
        }
        for (let i = 0; i < 1800; i += 1) {
          const st = await getTerminalJobStatus(started.jobId, "sync");
          if (!st.ok) {
            setOutput(`Status error: ${st.error}`);
            if (dryRun) setPreviewOk(false);
            return;
          }
          setOutput(st.output || "Running…");
          if (st.status === "done") {
            const finished = st.output || "";
            if (dryRun && previewAllowsUpdate(st.exitCode, finished)) {
              setPreviewOk(true);
              setOutput((prev) => `${prev}\n\nPreview OK — you can run Update wp-dev now.`);
            } else if (dryRun) {
              setPreviewOk(false);
              setOutput(
                (prev) =>
                  `${prev}\n\n${st.exitCode !== 0 ? `Update failed (exit ${st.exitCode ?? 1}).` : "Preview failed — Update stays locked."}`,
              );
            } else if (st.exitCode !== 0) {
              setOutput((prev) => `${prev}\n\nUpdate failed (exit ${st.exitCode ?? 1}).`);
            }
            return;
          }
          await new Promise((r) => window.setTimeout(r, 1000));
        }
        setOutput(
          (prev) =>
            `${prev}\n\nTimed out after 30 minutes. The job may still be running on the host — check before starting another.`,
        );
        if (dryRun) setPreviewOk(false);
      } finally {
        setBusy(false);
      }
    },
    [canRun, rebuildAdmin, restartStack, previewOk],
  );

  return (
    <div className="space-y-4">
      <h2 className="text-xl font-semibold text-slate-900 dark:text-white">Update wp-dev</h2>
      <p className="text-sm text-slate-600 dark:text-slate-400">
        Pull the latest wp-dev tool from git, rebuild the CLI and admin UI, and restart the local stack.
        Your WordPress site in <code className="rounded bg-slate-100 px-1 dark:bg-slate-800">wordpress/</code> is{" "}
        <strong>not</strong> replaced — only{" "}
        <code className="rounded bg-slate-100 px-1 dark:bg-slate-800">wordpress/admin/</code> is refreshed when
        admin rebuild is enabled.
      </p>

      <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-950 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-100">
        <strong>Safe:</strong> themes, plugins, uploads, and your local database stay as they are. This is not{" "}
        <code className="rounded bg-emerald-100/80 px-1 dark:bg-emerald-900/60">pull</code> from staging/production.
      </div>

      <div
        className={`rounded border px-3 py-2 text-xs ${
          runnerReady
            ? "border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-100"
            : "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100"
        }`}
      >
        {runnerMessage ||
          (runnerReady
            ? "Host runner ready. Update runs on your machine — wordpress/ site files are preserved."
            : "Loading runner…")}
      </div>

      {preflight ? (
        <div
          className={`rounded-lg border px-4 py-3 text-sm ${
            preflight.forkWorkflowRecommended
              ? "border-amber-200 bg-amber-50 text-amber-950 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100"
              : "border-slate-200 bg-slate-50 text-slate-800 dark:border-slate-700 dark:bg-slate-900/40 dark:text-slate-200"
          }`}
        >
          <p className="font-semibold">Pre-flight check</p>
          <ul className="mt-2 list-inside list-disc space-y-1 text-xs">
            <li>Upstream: {preflight.upstream ?? "(none)"}</li>
            {preflight.commitsBehind != null ? (
              <li>Behind upstream: {preflight.commitsBehind} commit(s)</li>
            ) : null}
            {preflight.commitsAhead != null ? (
              <li>Ahead of upstream: {preflight.commitsAhead} commit(s)</li>
            ) : null}
            <li>Dirty tracked files: {preflight.dirtyCount}</li>
            <li>Untracked files: {preflight.untrackedCount}</li>
          </ul>
          {preflight.forkWorkflowRecommended ? (
            <p className="mt-2 text-xs">
              <strong>Fork detected:</strong> create a safety branch and merge upstream manually (see README
              “Fork updates”). Do not rely on Update alone. Never run <code>git clean -fd</code> mid-merge.
            </p>
          ) : null}
          {preflight.warnings.length > 0 ? (
            <ul className="mt-2 list-inside list-disc space-y-1 text-xs">
              {preflight.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          ) : null}
          {preflight.info && preflight.info.length > 0 ? (
            <ul className="mt-2 list-inside list-disc space-y-1 text-xs text-slate-600 dark:text-slate-400">
              {preflight.info.map((i) => (
                <li key={i}>{i}</li>
              ))}
            </ul>
          ) : null}
          <p className="mt-2 text-xs">
            Back up gitignored config: wp-dev.config.json, docker/.env, and any project-specific secret files.
          </p>
        </div>
      ) : null}

      <div className="space-y-2 rounded-xl border border-slate-200 bg-white p-4 text-sm dark:border-slate-800 dark:bg-slate-900/60">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={rebuildAdmin}
            onChange={(e) => {
              setRebuildAdmin(e.target.checked);
              setPreviewOk(false);
            }}
            disabled={busy}
          />
          Rebuild admin UI (<code className="text-xs">wordpress/admin/</code> only)
        </label>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={restartStack}
            onChange={(e) => {
              setRestartStack(e.target.checked);
              setPreviewOk(false);
            }}
            disabled={busy}
          />
          Restart Docker stack after update (<code className="text-xs">wp-dev down && up</code>)
        </label>
        {previewOk ? (
          <p className="text-xs text-emerald-700 dark:text-emerald-300">Preview succeeded — Update is unlocked.</p>
        ) : (
          <p className="text-xs text-slate-500">Preview steps first (same pattern as Sync).</p>
        )}
      </div>

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={busy || !canRun}
          onClick={() => void runUpdate(true)}
          className="rounded-lg bg-brand-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
        >
          {busy ? "Working…" : "Preview steps"}
        </button>
        <button
          type="button"
          disabled={busy || !canRun || !previewOk}
          onClick={() => void runUpdate(false)}
          className="rounded-lg border border-slate-300 px-4 py-2 text-sm disabled:opacity-50 dark:border-slate-600"
          title={!previewOk ? "Run Preview steps first" : undefined}
        >
          {busy ? "Updating…" : "Update wp-dev now"}
        </button>
      </div>

      <p className="text-xs text-slate-500 dark:text-slate-400">
        CLI equivalent:{" "}
        <code className="rounded bg-slate-100 px-1 dark:bg-slate-800">npm run wp-dev -- update</code>
      </p>

      <pre className="max-h-96 overflow-auto rounded-lg border border-slate-200 bg-slate-50 p-3 text-[11px] dark:border-slate-700 dark:bg-slate-950">
        {output || "No output yet."}
      </pre>
    </div>
  );
}

import { useEffect, useState } from "react";
import {
  AdvancedPage,
  BackupPage,
  PRIMARY_TABS,
  SetupStagingPage,
  SyncPage,
  type PrimaryTab,
} from "@wpdev/web";
import { AdminAuthBar } from "./AdminAuthBar";
import { apiPhpUrl, loadProjectFolder, loadWpDevConfig } from "./api";
import { buildAdminApiHeaders } from "./adminAuthState";
import { LocalSiteUpdate } from "./LocalSiteUpdate";
import { logAdmin } from "./adminLog";

function readyHost(host: unknown): boolean {
  const value = typeof host === "string" ? host.trim().toLowerCase() : "";
  return value !== "" && !value.endsWith(".invalid");
}

/** Thin Vite shell: auth and LocalAdapter host wiring via `@wpdev/web-host`. */
export default function App() {
  const [tab, setTab] = useState<PrimaryTab>("setup");
  const [tabReady, setTabReady] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [dockerUp, setDockerUp] = useState<boolean | null>(null);
  const [projectFolder, setProjectFolder] = useState("");

  useEffect(() => {
    document.documentElement.classList.remove("dark");
  }, []);

  useEffect(() => {
    logAdmin("info", "App: loaded (knife-tip IA)", window.location.href);
  }, []);

  useEffect(() => {
    void loadProjectFolder().then((folder) => {
      if (folder) setProjectFolder(folder);
    });
  }, []);

  useEffect(() => {
    let stop = false;
    void loadWpDevConfig().then((cfg) => {
      if (stop) return;
      const staging = (cfg?.staging ?? {}) as { host?: string };
      const production = (cfg?.production ?? {}) as { host?: string };
      const configured = readyHost(staging.host) || readyHost(production.host);
      setTab(configured ? "sync" : "setup");
      setTabReady(true);
    }).catch(() => {
      if (!stop) {
        setTab("setup");
        setTabReady(true);
      }
    });
    return () => {
      stop = true;
    };
  }, []);

  useEffect(() => {
    let stop = false;
    const tick = () => {
      void fetch(apiPhpUrl("services"), {
        credentials: "same-origin",
        headers: buildAdminApiHeaders(),
      })
        .then((res) => res.json())
        .then((data: { registry?: { services?: { status?: string; health?: string }[] } | null }) => {
          if (stop) return;
          const services = data.registry?.services ?? [];
          if (services.length === 0) {
            setDockerUp(null);
            return;
          }
          setDockerUp(
            services.some((row) => row.status === "running" || row.health === "healthy" || row.health === "ok"),
          );
        })
        .catch(() => {
          if (!stop) setDockerUp(null);
        });
    };
    tick();
    const id = window.setInterval(tick, 8000);
    return () => {
      stop = true;
      window.clearInterval(id);
    };
  }, []);

  return (
    <div className="flex min-h-screen flex-col bg-slate-50 text-slate-900">
      <header className="border-b border-slate-200 bg-white px-4 py-3 shadow-sm">
        <div className="mx-auto flex max-w-5xl flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-sm font-bold tracking-tight text-slate-900">WP-dev Local</p>
              {projectFolder ? (
                <p className="text-xs text-slate-500">{projectFolder}</p>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setToolsOpen(true)}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-semibold text-slate-700 hover:bg-slate-50"
              >
                <span className={dockerUp ? "text-emerald-700" : "text-slate-400"}>●</span>{" "}
                {dockerUp === true ? "Docker running" : dockerUp === false ? "Docker stopped" : "Docker"}
              </button>
              <button
                type="button"
                onClick={() => setToolsOpen(true)}
                className={`rounded-lg border px-3 py-1.5 text-sm font-semibold ${
                  toolsOpen
                    ? "border-brand-600 bg-brand-50 text-brand-700"
                    : "border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
                }`}
              >
                Dev Tools
              </button>
              <AdminAuthBar />
            </div>
          </div>

          <nav className="flex justify-center" aria-label="Primary">
            <div className="inline-flex flex-wrap justify-center gap-1 rounded-full bg-slate-100 p-1">
              {PRIMARY_TABS.map((item) => {
                const active = tab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setTab(item.id)}
                    className={`rounded-full px-4 py-1.5 text-sm font-semibold ${
                      active ? "bg-white text-slate-900 shadow-sm" : "text-slate-600 hover:text-slate-900"
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          </nav>
        </div>
      </header>

      <main className="flex flex-1 justify-center p-4 sm:p-6">
        <div className="w-full max-w-5xl">
          <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8">
            {!tabReady ? (
              <p className="text-sm text-slate-500">Loading…</p>
            ) : (
              <>
                {tab === "backup" && <BackupPage />}
                {tab === "setup" && <SetupStagingPage />}
                {tab === "sync" && <SyncPage />}
                {tab === "update" && <LocalSiteUpdate />}
              </>
            )}
            {toolsOpen ? (
              <div className="fixed inset-0 z-40 flex justify-end bg-slate-900/30" onClick={() => setToolsOpen(false)}>
                <div
                  className="h-full w-full max-w-3xl overflow-auto bg-slate-50 p-4 shadow-xl sm:p-6"
                  onClick={(event) => event.stopPropagation()}
                >
                  <div className="mb-3 flex justify-end">
                    <button
                      type="button"
                      className="text-sm font-semibold text-slate-600"
                      onClick={() => setToolsOpen(false)}
                    >
                      Close
                    </button>
                  </div>
                  <AdvancedPage />
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </main>
    </div>
  );
}

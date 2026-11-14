import { useState } from "react";
import {
  ActivityLog,
  ConfigAssistant,
  ServicesTab,
  TerminalTab,
  Wizard,
} from "@wpdev/web-host";

type AdvId = "files" | "config" | "services" | "terminal" | "update";

const ADV_GROUPS: { title: string; items: { id: AdvId; label: string }[] }[] = [
  {
    title: "Dev tools",
    items: [
      { id: "services", label: "Ports" },
      { id: "terminal", label: "Terminal" },
      { id: "files", label: "Stack files" },
      { id: "config", label: "Config file" },
    ],
  },
];

const ADV_BLURB: Record<AdvId, string> = {
  files: "Compose paths and the terminal login. The site and the servers stay on Environments.",
  services: "Ports and Docker services when this computer will not start.",
  terminal: "This computer’s SSH public key, and a place to run a command.",
  update: "Update the WP-dev tool on this computer. This does not update WordPress.",
  config: "The saved project file, when Environments does not show what you expect.",
};

/**
 * Advanced (plan C.3/C.4) — power tools, not primary nav.
 */
export function AdvancedPage() {
  const [id, setId] = useState<AdvId>("services");

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
          Dev Tools
        </h1>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          Ports, the terminal, and the project file. Sync, backups, WordPress updates, and the WP-dev
          tool update are on their own tabs.
        </p>
      </div>

      <div className="flex flex-col gap-6 lg:flex-row">
      <nav className="flex shrink-0 flex-col gap-4 lg:w-52" aria-label="This computer">
        {ADV_GROUPS.map((group) => (
          <div key={group.title}>
            <p className="px-3 text-xs font-semibold uppercase tracking-wide text-slate-500">
              {group.title}
            </p>
            <div className="mt-1 flex flex-col gap-0.5">
              {group.items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setId(item.id)}
                  className={`rounded-lg px-3 py-2 text-left text-sm ${
                    id === item.id
                      ? "bg-slate-800 font-medium text-white dark:bg-slate-200 dark:text-slate-900"
                      : "text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
        ))}
      </nav>

      <div className="min-w-0 flex-1 rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900/60">
        <p className="mb-4 text-sm text-slate-600 dark:text-slate-400">{ADV_BLURB[id]}</p>
        {id === "files" && <Wizard surface="tools" />}
        {id === "config" && <ConfigAssistant />}
        {id === "services" && <ServicesTab />}
        {id === "terminal" && <TerminalTab />}
      </div>
      </div>

      <details className="rounded-xl border border-slate-200 dark:border-slate-800">
        <summary className="cursor-pointer px-3 py-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
          Activity log
        </summary>
        <div className="border-t border-slate-200 p-2 dark:border-slate-800">
          <ActivityLog />
        </div>
      </details>
    </div>
  );
}

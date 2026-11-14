import type { RunnerEnv } from "./adapter/types";

const OPTIONS: { id: RunnerEnv; label: string }[] = [
  { id: "local", label: "This computer" },
  { id: "production", label: "Production" },
  { id: "staging", label: "Staging" },
];

/** Same pills as Setup: This computer, Production, Staging. */
export function EnvPills({
  value,
  onChange,
}: {
  value: RunnerEnv;
  onChange: (env: RunnerEnv) => void;
}) {
  return (
    <div className="flex flex-wrap gap-2 text-xs" role="group" aria-label="Environment">
      {OPTIONS.map((item) => (
        <button
          key={item.id}
          type="button"
          aria-pressed={value === item.id}
          onClick={() => onChange(item.id)}
          className={`rounded-full px-3 py-1 font-medium ${
            value === item.id
              ? "bg-brand-600 text-white"
              : "bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-200"
          }`}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

export function isLocalhostLab(host: string): boolean {
  const name = host.trim().toLowerCase();
  return name === "127.0.0.1" || name === "localhost" || name === "::1";
}

/** Staging is one slot. The lab fills it when Setup saved the localhost lab. */
export function stagingTargetLine(host: string): string {
  const value = host.trim().toLowerCase();
  if (value === "" || value.endsWith(".invalid")) return "Staging is not set up yet.";
  if (isLocalhostLab(host)) return "Staging is the localhost lab.";
  return "";
}

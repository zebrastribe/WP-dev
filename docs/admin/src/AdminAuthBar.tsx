import { useEffect } from "react";
import { useAdminAuth } from "./AdminAuthProvider";

function isLoopbackAdmin(): boolean {
  if (typeof window === "undefined") return false;
  const host = window.location.hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

export function AdminAuthBar() {
  const { loading, tokenConfigured, authenticated, logout, requestUnlock } = useAdminAuth();
  const loopback = isLoopbackAdmin();

  useEffect(() => {
    if (loading || authenticated || !loopback) return;
    requestUnlock();
  }, [loading, authenticated, loopback, requestUnlock]);

  if (loading || (loopback && !authenticated)) {
    return (
      <span className="text-xs text-slate-500 dark:text-slate-400">
        {loopback ? "Admin ready…" : "Checking admin session…"}
      </span>
    );
  }

  if (!tokenConfigured && !loopback) {
    return (
      <span className="text-xs text-amber-700 dark:text-amber-300">
        Set <code className="rounded bg-amber-100/80 px-1 dark:bg-amber-900/50">WPDEV_ADMIN_SAVE_TOKEN</code> in{" "}
        docker/.env and restart the stack.
      </span>
    );
  }

  if (authenticated) {
    return (
      <button
        type="button"
        onClick={() => void logout()}
        className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-50"
      >
        Sign out
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={requestUnlock}
      className="rounded-lg bg-brand-600 px-3 py-1.5 text-xs font-semibold text-white"
    >
      Unlock admin
    </button>
  );
}

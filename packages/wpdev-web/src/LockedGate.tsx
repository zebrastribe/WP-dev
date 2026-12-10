import { useEffect, type ReactNode } from "react";
import { useAdminAuth, useRunnerSecrets } from "@wpdev/web-host";
import { secondaryAccentButtonClass } from "./uiClasses";

type LockedGateProps = {
  /** One sentence when the admin session is locked. */
  message: string;
  children: ReactNode;
};

function isLoopbackAdmin(): boolean {
  if (typeof window === "undefined") return false;
  const host = window.location.hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

/**
 * Empty state until runners can run. On localhost, auto-unlocks without token jargon.
 */
export function LockedGate({ message, children }: LockedGateProps) {
  const { authenticated, loading, requestUnlock } = useAdminAuth();
  const { canRun, runnerMessage } = useRunnerSecrets(message);
  const loopback = isLoopbackAdmin();

  useEffect(() => {
    if (loading || authenticated || !loopback) return;
    requestUnlock();
  }, [loading, authenticated, loopback, requestUnlock]);

  if (canRun) return <>{children}</>;

  return (
    <div className="rounded-xl border border-amber-200 bg-amber-50 px-5 py-6 dark:border-amber-900/60 dark:bg-amber-950/30">
      <p className="text-sm text-amber-950 dark:text-amber-100">
        {!authenticated
          ? loopback
            ? "Starting admin session…"
            : message
          : runnerMessage || message}
      </p>
      {!authenticated && !loopback ? (
        <button
          type="button"
          onClick={requestUnlock}
          className={`${secondaryAccentButtonClass} mt-4 rounded-lg px-4 py-2 text-sm`}
        >
          Unlock admin
        </button>
      ) : null}
    </div>
  );
}

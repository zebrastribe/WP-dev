import { spawn } from "node:child_process";
import type { LoadedConfig } from "../config/load.js";
import { cmdUp } from "./up.js";
import { getPublishedLocalAccess } from "../utils/published-local-urls.js";
import { assertDockerReady } from "../utils/docker-prereq.js";

function openBrowser(url: string): void {
  const command = process.platform === "darwin" ? "open" : "xdg-open";
  if (process.platform === "win32") return;
  try {
    const child = spawn(command, [url], { detached: true, stdio: "ignore" });
    child.unref();
  } catch {
    /* The printed address is enough when no browser can be opened. */
  }
}

/**
 * One-shot first run: Docker only, relocate busy ports, open admin.
 * SSH/rsync are checked when a remote Sync/Backup runs — not here.
 */
export async function cmdQuickstart(loaded: LoadedConfig): Promise<void> {
  assertDockerReady();

  console.error("\nStarting WordPress on this computer…\n");
  await cmdUp(loaded, { relocatePorts: true });

  const { admin, site } = getPublishedLocalAccess(loaded);
  openBrowser(admin);
  console.error("\nReady. You can close this window. WordPress keeps running.");
  console.error(`Open: ${admin}`);
  console.error(`Site: ${site}`);
  console.error(
    "\nIn Environments: add SSH access and site URLs. Then Backup and Sync work.\n",
  );
}

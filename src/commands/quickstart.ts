import { spawn } from "node:child_process";
import type { LoadedConfig } from "../config/load.js";
import { cmdUp } from "./up.js";
import { getPublishedLocalAccess } from "../utils/published-local-urls.js";
import { assertHostSyncTools } from "../utils/host-prereq.js";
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
 * One-shot first run: verify host tools, start Docker stack, print simple next steps.
 */
export async function cmdQuickstart(loaded: LoadedConfig): Promise<void> {
  assertDockerReady();
  try {
    assertHostSyncTools();
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    throw e;
  }

  console.error("\nStarting WordPress on this computer…\n");
  await cmdUp(loaded);

  const { admin, site } = getPublishedLocalAccess(loaded);
  openBrowser(admin);
  console.error("\nReady. You can close this window. WordPress keeps running.");
  console.error(`Open: ${admin}`);
  console.error(`Site: ${site}`);
  console.error("\nIn the browser: click Unlock if you see it, then follow Setup.");
  console.error("Theme files is the usual copy. Full site also replaces the database.");
  console.error("Connecting a server you already have is done in Setup.\n");
}

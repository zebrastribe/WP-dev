/**
 * One command for WP-dev Local: npm start
 * Installs and builds the first time, then starts WordPress and opens Environments.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const firstTime = !existsSync("node_modules") || !existsSync("dist/cli.js");
if (firstTime) {
  console.log("First time setup. This can take a few minutes.\n");
  run("npm", ["run", "setup"]);
}

run("node", ["dist/cli.js", "quickstart"]);

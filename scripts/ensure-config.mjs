import { copyFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const target = join(root, "wp-dev.config.json");
const example = join(root, "wp-dev.config.example.json");
if (!existsSync(target) && existsSync(example)) {
  copyFileSync(example, target);
  console.warn(
    "wp-dev: created wp-dev.config.json. In the admin Environments tab, add SSH access and site URLs — then Backup and Sync work.",
  );
}

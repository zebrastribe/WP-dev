import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertSafeArchive } from "../src/commands/restore.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function archive(name: string, member: string): string {
  const root = mkdtempSync(join(tmpdir(), "wpdev-archive-"));
  dirs.push(root);
  const src = join(root, "src");
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, "ok.txt"), "ok");
  const tarPath = join(root, "backup.tgz");
  execFileSync("tar", ["-C", src, "-czf", tarPath, "--transform", `s,ok.txt,${member},`, "ok.txt"]);
  return tarPath;
}

describe("backup archive members", () => {
  it("accepts a normal member and refuses a path that leaves the directory", async () => {
    await expect(assertSafeArchive(archive("ok", "site/ok.txt"))).resolves.toBeUndefined();
    await expect(assertSafeArchive(archive("bad", "../../escape.txt"))).rejects.toThrow(/cannot be restored/);
  });
});

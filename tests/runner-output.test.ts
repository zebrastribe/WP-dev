import { describe, expect, it } from "vitest";
import { capRunnerOutput, RUNNER_OUTPUT_OMITTED } from "../docker/runner-output.mjs";

describe("capRunnerOutput", () => {
  it("returns short output unchanged", () => {
    expect(capRunnerOutput("hello", " world", 64_000)).toBe("hello world");
  });

  it("keeps the first line and the last line once output exceeds the cap", () => {
    const head = "COMMAND: wp-dev pull production --dry-run\n";
    const middle = "x".repeat(70_000);
    const tail = "\nDONE last-line";
    const capped = capRunnerOutput("", head + middle + tail, 64_000);
    expect(capped.startsWith(head)).toBe(true);
    expect(capped.endsWith(tail)).toBe(true);
    expect(capped).toContain(RUNNER_OUTPUT_OMITTED);
    expect(capped.length).toBeLessThanOrEqual(64_000);
  });

  it("does not drop the head when a later chunk arrives", () => {
    let out = capRunnerOutput("", "START\n" + "a".repeat(70_000), 64_000);
    out = capRunnerOutput(out, "\nEND", 64_000);
    expect(out.startsWith("START\n")).toBe(true);
    expect(out.endsWith("\nEND")).toBe(true);
    expect(out.length).toBeLessThanOrEqual(64_000);
  });
});

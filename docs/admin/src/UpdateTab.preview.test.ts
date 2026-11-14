import { describe, expect, it } from "vitest";
import { previewAllowsUpdate } from "./UpdateTab";

describe("previewAllowsUpdate", () => {
  it("unlocks only a clean successful preview", () => {
    expect(previewAllowsUpdate(0, "Dry run — would run:\n1. Pull latest wp-dev from git")).toBe(true);
  });

  it("keeps Update locked when the preview says git pull will fail", () => {
    expect(
      previewAllowsUpdate(0, "Not a git repository — git pull will fail unless you use --skip-pull."),
    ).toBe(false);
  });

  it("keeps Update locked when the preview exits non-zero", () => {
    expect(previewAllowsUpdate(1, "Dry run — would run")).toBe(false);
  });
});

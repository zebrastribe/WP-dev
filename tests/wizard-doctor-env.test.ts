import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("Wizard doctor buttons", () => {
  const src = readFileSync(join("docs/admin/src/Wizard.tsx"), "utf8");

  it("Production section runs doctor production, not staging", () => {
    const prodHeading = src.indexOf(">Production</h2>");
    const stagingHeading = src.indexOf(">Staging</h2>");
    expect(prodHeading).toBeGreaterThan(0);
    expect(stagingHeading).toBeGreaterThan(prodHeading);
    const livePanel = src.slice(prodHeading, stagingHeading);
    expect(livePanel).toContain("doctor production --http");
    expect(livePanel).toContain('env: "production"');
    expect(livePanel).toContain("Full doctor (production)");
    expect(livePanel).not.toContain("doctor staging --http");
  });

  it("Staging section probes SSH and does not run doctor staging", () => {
    const stagingHeading = src.indexOf(">Staging</h2>");
    expect(stagingHeading).toBeGreaterThan(0);
    const stagingPanel = src.slice(stagingHeading);
    expect(stagingPanel).toContain('buildSshTestCommand("staging")');
    expect(stagingPanel).toContain('env: "staging"');
    expect(stagingPanel).toContain("Probe staging");
    expect(stagingPanel).not.toContain("doctor staging --http");
  });
});

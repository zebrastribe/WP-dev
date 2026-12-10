import { describe, expect, it } from "vitest";
import { detectPhp } from "../src/services/php-version.js";
import { wpDevConfigSchema } from "../src/config/schema.js";
import {
  assertRemoteConfigured,
  isPlaceholderRemoteHost,
  isStagingRemotePlaceholder,
  STAGING_PLACEHOLDER_SSH_PATH,
} from "../src/utils/remote-placeholder.js";

describe("isPlaceholderRemoteHost", () => {
  it("treats .invalid as placeholder", () => {
    expect(isPlaceholderRemoteHost("staging.example.invalid")).toBe(true);
  });

  it("does not flag normal hosts", () => {
    expect(isPlaceholderRemoteHost("linux159.unoeuro.com")).toBe(false);
    expect(isPlaceholderRemoteHost("north.example")).toBe(false);
    expect(isPlaceholderRemoteHost("localhost")).toBe(false);
  });

  it("refuses a pull against the template host before SSH", () => {
    expect(() => assertRemoteConfigured("staging", "staging.example.invalid")).toThrow(
      /Staging is not set up yet/,
    );
    expect(() => assertRemoteConfigured("production", "ssh.simply.com")).not.toThrow();
  });
});

function minimalConfig(
  staging: { host: string; path: string; url: string },
): ReturnType<typeof wpDevConfigSchema.parse> {
  return wpDevConfigSchema.parse({
    project: "t",
    local: {
      url: "http://localhost:8888",
      path: "./docker",
      wpRoot: "./wordpress",
    },
    staging: { ...staging, user: "u" },
    production: {
      host: "p.test",
      user: "u",
      path: "/var/www/p",
      url: "https://p.test",
    },
  });
}

describe("isStagingRemotePlaceholder", () => {
  it("detects .invalid staging host", () => {
    const c = minimalConfig({
      host: "staging.example.invalid",
      path: "/var/www/x",
      url: "https://staging.example.invalid",
    });
    expect(isStagingRemotePlaceholder(c)).toBe(true);
  });

  it("detects placeholder staging path", () => {
    const c = minimalConfig({
      host: "staging.real.test",
      path: STAGING_PLACEHOLDER_SSH_PATH,
      url: "https://staging.real.test",
    });
    expect(isStagingRemotePlaceholder(c)).toBe(true);
  });

  it("reports placeholder staging without opening SSH", async () => {
    const config = minimalConfig({
      host: "staging.example.invalid",
      path: STAGING_PLACEHOLDER_SSH_PATH,
      url: "https://staging.example.invalid",
    });
    const result = await detectPhp({ config, configDir: "/tmp/wpdev-placeholder" }, "staging");
    expect(result.configured).toBe(false);
    expect(result.supported).toBe(false);
    expect(result.detail).toContain("staging.example.invalid");
    expect(result.detail).not.toContain("known_hosts");
  });

  it("returns false for real staging", () => {
    const c = minimalConfig({
      host: "staging.north.example",
      path: "/var/www/north.example",
      url: "https://staging.north.example",
    });
    expect(isStagingRemotePlaceholder(c)).toBe(false);
  });
});

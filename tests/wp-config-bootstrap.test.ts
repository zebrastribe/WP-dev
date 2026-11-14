import { describe, expect, it } from "vitest";
import { remoteWpConfigBootstrap } from "../src/services/wpcli.js";

describe("remote wp-config bootstrap", () => {
  it("keeps the database password off the command line", () => {
    const password = "s3cret-not-in-argv";
    const built = remoteWpConfigBootstrap({
      wpPath: "/var/www/html",
      name: "wordpress",
      user: "wp",
      password,
      host: "db",
      prefix: "wp_",
    });
    expect(built.stdin).toBe(password);
    expect(built.command.includes(password)).toBe(false);
    expect(built.command).toContain("stream_get_contents(STDIN)");
    expect(built.command).not.toContain("--dbpass=");
  });
});

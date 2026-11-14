import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { ConfigAssistant } from "./ConfigAssistant";

let resolveLoad: (value: Record<string, unknown> | null) => void = () => {};

vi.mock("./api", () => ({
  loadWpDevConfig: () =>
    new Promise<Record<string, unknown> | null>((resolve) => {
      resolveLoad = resolve;
    }),
  saveDockerEnvSecrets: vi.fn(),
}));

vi.mock("./AdminAuthProvider", () => ({
  useAdminAuth: () => ({
    authenticated: true,
    requestUnlock: vi.fn(),
  }),
}));

describe("ConfigAssistant loading", () => {
  it("does not show example JSON before the project file loads", async () => {
    render(<ConfigAssistant />);
    expect(screen.getByText("Loading configuration…")).toBeInTheDocument();
    expect(screen.queryByDisplayValue("my-site")).toBeNull();
    expect(screen.queryByText(/example defaults/)).toBeNull();

    resolveLoad({
      project: "local-evi",
      local: { url: "http://127.0.0.1:8894" },
      staging: { host: "staging.example.invalid" },
      production: { host: "ssh.simply.com" },
    });

    expect(await screen.findByDisplayValue("local-evi")).toBeInTheDocument();
    expect(screen.queryByDisplayValue("my-site")).toBeNull();
    expect(screen.queryByText(/example defaults/)).toBeNull();
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Wizard } from "./Wizard";

vi.mock("./AdminAuthProvider", () => ({
  useAdminAuth: () => ({
    authenticated: true,
    authVersion: 1,
    requestUnlock: vi.fn(),
  }),
}));

vi.mock("./useRunnerSecrets", () => ({
  useRunnerSecrets: () => ({
    terminalAuth: "",
    runnerMessage: "Ready",
    canRun: true,
  }),
}));

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return {
    ...actual,
    loadWpDevConfigDetailed: vi.fn(async () => ({ status: "missing" as const })),
    loadLocalStatus: vi.fn(async () => ({ ok: false as const, error: "offline" })),
    loadStagingDbSecrets: vi.fn(async () => ({ ok: false as const, error: "none" })),
    loadSimplyStatus: vi.fn(async () => ({ ok: false as const, error: "none" })),
  };
});

describe("Wizard step flow", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("skips Production and Staging for a new local site", async () => {
    const user = userEvent.setup();
    render(<Wizard />);

    await screen.findByRole("radio", { name: /New local WordPress/i });
    await user.click(screen.getByRole("radio", { name: /New local WordPress/i }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Production" })).toBeNull();
    });
    expect(screen.queryByRole("button", { name: "Staging" })).toBeNull();
    expect(screen.queryByText(/DNS provider/i)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Next →" }));

    expect(await screen.findByRole("link", { name: /WordPress installer/i })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "First backup" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "← Previous" }));
    expect(screen.getByRole("radio", { name: /New local WordPress/i })).toBeTruthy();
  });

  it("keeps staging writes separate from the read-only check", async () => {
    const user = userEvent.setup();
    render(<Wizard />);

    await user.click(await screen.findByRole("radio", { name: /Connect Production and Staging/i }));
    await screen.findByRole("button", { name: "Production" });
    await user.click(screen.getAllByRole("button", { name: "Next →" }).at(-1)!);
    expect(await screen.findByText(/Dev Tools → Terminal/i)).toBeTruthy();
    expect(screen.queryByText("Browser terminal (optional)")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Staging" }));
    expect(screen.getByRole("checkbox", { name: "Localhost lab" })).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: "My own server" })).toBeTruthy();

    await user.click(screen.getByRole("checkbox", { name: "Localhost lab" }));
    expect(screen.getByText(/127\.0\.0\.1:18080/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Run staging check" })).toBeNull();

    await user.click(screen.getByRole("checkbox", { name: "My own server" }));
    expect(screen.getByText(/127\.0\.0\.1:18080/)).toBeTruthy();
    expect(screen.getByText("Staging uses")).toBeTruthy();

    const check = screen.getByRole("button", { name: "Check connection" });
    expect(check).toHaveProperty("disabled", true);
    expect(screen.getByText(/Enter host, user, path, and URL/)).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Database" })).toBeTruthy();
    expect(screen.queryByText("Individual checks")).toBeNull();
    expect(screen.queryByRole("button", { name: "Run readiness check" })).toBeNull();
    expect(screen.queryByText(/Ready — click the button/)).toBeNull();
    expect(screen.queryByDisplayValue("staging.example.invalid")).toBeNull();
    expect(screen.queryByText("Browser terminal (optional)")).toBeNull();
  });
});

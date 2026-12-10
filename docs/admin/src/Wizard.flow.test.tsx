import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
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

describe("Wizard knife-tip Environments form", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("shows Local, Production, Staging, and Save on one surface", async () => {
    render(<Wizard />);

    await waitFor(() => {
      expect(screen.getByText(/Local WordPress URL/i)).toBeTruthy();
    });
    expect(screen.getByRole("heading", { name: "Production" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Staging" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Save environments/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Next →" })).toBeNull();
    expect(screen.queryByRole("radio", { name: /New local WordPress/i })).toBeNull();
  });

  it("marks staging site URL as required and offers Probe", async () => {
    render(<Wizard />);

    await screen.findByRole("heading", { name: "Staging" });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Probe staging/i })).toBeTruthy();
    });
    expect(screen.getAllByText(/required for DB sync/i).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: /Generate SSH key/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Copy public key/i })).toBeTruthy();
  });
});

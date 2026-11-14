import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SyncPage } from "@wpdev/web/pages/SyncPage";

const runJob = vi.hoisted(() => vi.fn());

vi.mock("@wpdev/web-host", () => ({
  useAdminAuth: () => ({ authenticated: true, requestUnlock: vi.fn() }),
  useRunnerSecrets: () => ({ canRun: true, runnerMessage: "Ready" }),
  useRunnerJob: () => ({
    job: { phase: "idle", output: "", exitCode: null, error: null, label: "", startedAt: null },
    run: vi.fn(),
    cancel: vi.fn(),
    outputRef: { current: null },
    reset: vi.fn(),
    isRunning: false,
  }),
  createLocalAdapter: () => ({ runJob }),
  loadWpDevConfig: vi.fn(async () => ({
    local: {},
    staging: { host: "staging.example.invalid", url: "https://staging.example.invalid" },
    production: { host: "ssh.example.com", url: "https://example.com" },
  })),
  loadLocalStatus: vi.fn(async () => ({ ok: false })),
  logAdmin: vi.fn(),
  syncActionsForRoute: vi.fn(),
  themeActionsForRoute: vi.fn(() => "wpdev_push_theme"),
  JobProgressPanel: () => null,
  SyncTab: () => null,
}));

describe("SyncPage theme placeholder host", () => {
  it("blocks Local → Staging theme preview when staging is still the template", async () => {
    const user = userEvent.setup();
    render(<SyncPage mode="theme" />);
    expect(await screen.findByText("Staging is not set up yet.")).toBeInTheDocument();
    expect(screen.queryByText(/Save the server on Setup/)).not.toBeInTheDocument();
    const preview = screen.getByRole("button", { name: "Preview changes" });
    expect(preview).toBeDisabled();
    await user.click(preview);
    expect(runJob).not.toHaveBeenCalled();
  });
});

import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { AdvancedPage } from "@wpdev/web/pages/AdvancedPage";

vi.mock("@wpdev/web-host", () => ({
  ActivityLog: () => null,
  ConfigAssistant: () => null,
  HistoryRollback: () => <h2>Restore points panel</h2>,
  PhpVersionsPanel: () => null,
  ServicesTab: () => null,
  SyncTab: () => null,
  TerminalTab: () => null,
  UpdateTab: () => null,
  Wizard: () => null,
}));

describe("Advanced restore points", () => {
  it("keeps machine tools and leaves restore points off this page", () => {
    render(<AdvancedPage />);
    expect(screen.getByRole("heading", { name: "Dev Tools" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Ports" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Restore points" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Theme files" })).toBeNull();
  });
});

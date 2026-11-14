export type PrimaryTab = "backup" | "setup" | "sync" | "update" | "advanced";

/** Primary workflow. The setup id stays so existing #setup links still open Environments. */
export const PRIMARY_TABS: Array<{ id: PrimaryTab; label: string; hint: string }> = [
  { id: "sync", label: "Sync", hint: "Pull · push · scope" },
  { id: "backup", label: "Backups", hint: "Snapshots · restore · import" },
  { id: "update", label: "Updates", hint: "WordPress · plugins · tool" },
  { id: "setup", label: "Environments", hint: "Local · Staging · Production" },
];

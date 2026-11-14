import { posixShellQuote } from "./shell-quote.js";

/** A crashed run stops blocking the server after this long. */
export const REMOTE_GUARD_TTL_SECONDS = 45 * 60;

export type GuardScriptAction = "acquire" | "release" | "bump";

export function assertGuardWpPath(wpPath: string): string {
  const path = wpPath.trim().replace(/\/+$/, "");
  if (!path.startsWith("/") || path.includes("..") || /[\s'"`$\\]/.test(path)) {
    throw new Error("That WordPress path cannot be used.");
  }
  return path;
}

export function assertGuardToken(token: string): string {
  const value = token.trim().toLowerCase();
  if (!/^[a-f0-9]{16,64}$/.test(value)) throw new Error("That lock token cannot be used.");
  return value;
}

export function assertGuardLabel(value: string, label: string): string {
  const text = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,60}$/.test(text)) {
    throw new Error(`That ${label} cannot be used.`);
  }
  return text;
}

/** A push may continue only when this writer last copied the generation now on the server. */
export function guardAllowsWrite(remembered: number | null, current: number): "ok" | "changed" {
  if (!Number.isInteger(current) || current < 0) return "changed";
  if (current === 0) return "ok";
  if (remembered === null || remembered !== current) return "changed";
  return "ok";
}

export function guardBusyMessage(envLabel: string, holder: string, op: string, untilSec: number, nowSec: number): string {
  const minutes = Math.max(1, Math.ceil((untilSec - nowSec) / 60));
  return `${envLabel} is in use by ${holder} (${op}). Try again in ${minutes} minutes.`;
}

export function guardChangedMessage(envLabel: string): string {
  return `${envLabel} changed after the last pull. Pull before you push.`;
}

export function guardTargetKey(host: string, wpPath: string): string {
  return `${host.trim()}|${assertGuardWpPath(wpPath)}`;
}

/**
 * Shell run on the WordPress host. The lock lives beside the site when that
 * directory is writable, and inside an excluded folder otherwise.
 */
export function buildRemoteGuardScript(input: {
  action: GuardScriptAction;
  wpPath: string;
  holder: string;
  op: string;
  token: string;
  ttlSeconds?: number;
}): string {
  const wp = posixShellQuote(assertGuardWpPath(input.wpPath));
  const holder = posixShellQuote(assertGuardLabel(input.holder, "lock name"));
  const op = posixShellQuote(assertGuardLabel(input.op, "operation"));
  const token = posixShellQuote(assertGuardToken(input.token));
  const ttl = input.ttlSeconds ?? REMOTE_GUARD_TTL_SECONDS;
  if (!Number.isInteger(ttl) || ttl < 60 || ttl > 24 * 60 * 60) {
    throw new Error("That lock time cannot be used.");
  }
  const action = input.action;
  return `set -eu
WP=${wp}
HOLDER=${holder}
OP=${op}
TOKEN=${token}
TTL=${ttl}
NOW=$(date +%s)
PARENT=$(dirname "$WP")
BASE=$(basename "$WP")
GUARD="$PARENT/.wp-dev-guard/$BASE"
if ! mkdir -p "$GUARD" 2>/dev/null; then
  home="\${HOME-}"
  if [ -z "$home" ] || ! mkdir -p "$home/.wp-dev-guard/$BASE" 2>/dev/null; then
    echo WPDEV_GUARD_BUSY
    echo "WPDEV_GUARD_HOLDER unknown"
    echo "WPDEV_GUARD_OP lock"
    echo "WPDEV_GUARD_UNTIL $((NOW + 60))"
    exit 2
  fi
  GUARD="$home/.wp-dev-guard/$BASE"
fi
chmod 700 "$GUARD" 2>/dev/null || true
LOCK="$GUARD/lock"
GEN="$GUARD/generation"
read_gen() { if [ -f "$GEN" ]; then cat "$GEN"; else echo 0; fi; }
write_lock() {
  tmp="$GUARD/.meta.$TOKEN"
  printf '%s\\n%s\\n%s\\n%s\\n' "$HOLDER" "$OP" "$((NOW + TTL))" "$TOKEN" > "$tmp"
  mv "$tmp" "$LOCK/meta"
}
take() {
  if mkdir "$LOCK" 2>/dev/null; then
    write_lock
    echo WPDEV_GUARD_OK
    echo "WPDEV_GUARD_GENERATION $(read_gen)"
    exit 0
  fi
  return 1
}
busy() {
  echo WPDEV_GUARD_BUSY
  echo "WPDEV_GUARD_HOLDER $(sed -n '1p' "$LOCK/meta" 2>/dev/null || echo unknown)"
  echo "WPDEV_GUARD_OP $(sed -n '2p' "$LOCK/meta" 2>/dev/null || echo ${op})"
  echo "WPDEV_GUARD_UNTIL $(sed -n '3p' "$LOCK/meta" 2>/dev/null || echo $((NOW + 60)))"
  exit 2
}
ACTION=${posixShellQuote(action)}
lock_age() {
  mtime=$(stat -c %Y "$LOCK" 2>/dev/null || echo "$NOW")
  echo $((NOW - mtime))
}
if [ "$ACTION" = "acquire" ]; then
  take || true
  if [ -f "$LOCK/meta" ]; then
    UNTIL=$(sed -n '3p' "$LOCK/meta" 2>/dev/null || echo 0)
    if [ "$UNTIL" -gt "$NOW" ] 2>/dev/null; then busy; fi
  else
    age=$(lock_age)
    if [ "$age" -lt 5 ]; then busy; fi
  fi
  rm -rf "$LOCK"
  take || busy
fi
if [ "$ACTION" = "release" ] && [ ! -d "$LOCK" ]; then
  echo WPDEV_GUARD_OK
  exit 0
fi
HAVE=$(sed -n '4p' "$LOCK/meta" 2>/dev/null || true)
if [ "$HAVE" != "$TOKEN" ]; then busy; fi
if [ "$ACTION" = "release" ]; then
  rm -rf "$LOCK"
  echo WPDEV_GUARD_OK
  exit 0
fi
NEXT=$(( $(read_gen) + 1 ))
printf '%s\\n' "$NEXT" > "$GEN"
echo WPDEV_GUARD_OK
echo "WPDEV_GUARD_GENERATION $NEXT"
exit 0
`;
}

export type GuardResult =
  | { ok: true; generation: number }
  | { ok: false; holder: string; op: string; until: number };

export function parseGuardResult(stdout: string, code: number | null): GuardResult {
  const lines = stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  const field = (name: string) => lines.find((line) => line.startsWith(`${name} `))?.slice(name.length + 1) ?? "";
  if (code === 0 && lines.includes("WPDEV_GUARD_OK")) {
    const generation = Number(field("WPDEV_GUARD_GENERATION") || "0");
    if (!Number.isInteger(generation) || generation < 0) {
      throw new Error("The server returned a generation that cannot be used.");
    }
    return { ok: true, generation };
  }
  if (code === 2 && lines.includes("WPDEV_GUARD_BUSY")) {
    const until = Number(field("WPDEV_GUARD_UNTIL") || "0");
    return {
      ok: false,
      holder: field("WPDEV_GUARD_HOLDER") || "unknown",
      op: field("WPDEV_GUARD_OP") || "change",
      until: Number.isInteger(until) ? until : 0,
    };
  }
  throw new Error("Could not lock the server.");
}

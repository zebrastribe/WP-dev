/** Host header is this machine, not a DNS name that happens to point here. */
export function hostIsLoopback(hostHeader) {
  const raw = String(hostHeader ?? "").split(",")[0].trim().toLowerCase();
  if (!raw) return false;
  let name = raw;
  if (name.startsWith("[")) {
    const end = name.indexOf("]");
    name = end > 1 ? name.slice(1, end) : "";
  } else {
    name = name.replace(/:\d+$/, "");
  }
  return name === "localhost" || name === "127.0.0.1" || name === "::1";
}

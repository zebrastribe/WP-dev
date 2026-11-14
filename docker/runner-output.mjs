/** Marker inserted once, between a frozen head and a rolling tail. */
export const RUNNER_OUTPUT_OMITTED = "\n[earlier output omitted]\n";

const HEAD = 2000;

/**
 * Keep the start of a job log and the newest bytes.
 * A plain tail slice drops the command line once output passes the cap.
 */
export function capRunnerOutput(current, chunk, max = 64_000) {
  const marker = RUNNER_OUTPUT_OMITTED;
  const markerAt = current.indexOf(marker);
  let head;
  let tail;
  if (markerAt === -1) {
    const combined = current + chunk;
    if (combined.length <= max) return combined;
    const headLen = Math.min(HEAD, Math.max(0, max - marker.length - 1));
    head = combined.slice(0, headLen);
    tail = combined.slice(headLen);
  } else {
    head = current.slice(0, markerAt);
    tail = current.slice(markerAt + marker.length) + chunk;
  }
  const tailBudget = max - head.length - marker.length;
  if (tailBudget <= 0) return (head + marker).slice(0, max);
  if (tail.length > tailBudget) tail = tail.slice(-tailBudget);
  return head + marker + tail;
}

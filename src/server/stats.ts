/** CPU and memory per app, summed over the app's process group / process tree. */
import { platform, type ProcUsage } from "../platform";

export type Usage = ProcUsage;

const MAX_AGE_MS = 1500;
let byRoot = new Map<number, Usage>();
let sampledAt = 0;
let pending: Promise<void> | undefined;

export function refresh(rootPids: number[] = []): Promise<void> {
  if (Date.now() - sampledAt < MAX_AGE_MS) return Promise.resolve();
  pending ??= platform
    .sampleStats(rootPids)
    .then((next) => {
      byRoot = next;
      sampledAt = Date.now();
    })
    .catch(() => {})
    .finally(() => (pending = undefined));
  return pending;
}

export function usage(pid?: number): Usage | null {
  const entry = pid ? byRoot.get(pid) : undefined;
  return entry ? { cpu: Math.round(entry.cpu * 10) / 10, mem: Math.round(entry.mem) } : null;
}

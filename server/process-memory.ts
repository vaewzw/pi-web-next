import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Used only by the maintenance timer, never on token updates. */
export function processRss(pid: number | undefined): number {
  if (pid) {
    try {
      const rss = /^VmRSS:\s+(\d+)\s+kB/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'));
      if (rss) return Number(rss[1]) * 1024;
    } catch { /* Process exited, or procfs is unavailable. */ }
  }
  // Conservative reservation when the platform cannot report a child's RSS.
  return 256 * 1024 * 1024;
}

export function availableMemory(): number {
  let available = os.freemem();
  try {
    const value = /^MemAvailable:\s+(\d+)\s+kB/m.exec(readFileSync('/proc/meminfo', 'utf8'));
    if (value) available = Number(value[1]) * 1024;
  } catch { /* Portable fallback. */ }
  // Respect finite cgroup-v2 limits at the service and each ancestor. A host
  // with abundant memory can still put this service in a constrained slice.
  try {
    const group = /^0::(\/[^\n]*)/m.exec(readFileSync('/proc/self/cgroup', 'utf8'))?.[1];
    if (group) {
      const root = '/sys/fs/cgroup';
      let directory = path.resolve(root, `.${group}`);
      while (directory === root || directory.startsWith(root + '/')) {
        try {
          const limit = readFileSync(path.join(directory, 'memory.max'), 'utf8').trim();
          const current = Number(readFileSync(path.join(directory, 'memory.current'), 'utf8').trim());
          if (limit !== 'max' && Number.isFinite(Number(limit)) && Number.isFinite(current)) available = Math.min(available, Math.max(0, Number(limit) - current));
        } catch { /* Some namespace ancestors are not mounted. */ }
        if (directory === root) break;
        directory = path.dirname(directory);
      }
    }
  } catch { /* No cgroup-v2 metadata on this platform. */ }
  return available;
}

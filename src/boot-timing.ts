/**
 * Where a boot's time went: one line in the log once the server answers,
 * `[boot] 21.4 s: history 6.1 s, claims 5.0 s, …`, the longest part first.
 * createStrut calls `part(name)` at the end of each part of the boot.
 */
export interface BootTiming {
  /** The time since the last call (or the start) was `name`'s; more than one call adds up. */
  part(name: string): void;
  /** The line to log: the parts of at least `min` ms (default 200), the rest as "other". */
  line(min?: number): string;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

export function bootTiming(now: () => number = () => performance.now()): BootTiming {
  const start = now();
  let last = start;
  const parts = new Map<string, number>();
  return {
    part(name) {
      const at = now();
      parts.set(name, (parts.get(name) ?? 0) + at - last);
      last = at;
    },
    line(min = 200) {
      const total = last - start;
      const shown = [...parts].filter(([, ms]) => ms >= min).sort((a, b) => b[1] - a[1]);
      const other = total - shown.reduce((sum, [, ms]) => sum + ms, 0);
      return `[boot] ${seconds(total)}: ${[...shown.map(([name, ms]) => `${name} ${seconds(ms)}`), ...(other >= min ? [`other ${seconds(other)}`] : [])].join(", ") || "nothing slow"}`;
    },
  };
}

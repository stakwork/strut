// What `app/scale-wall` answers (src/scale/live.ts), and the folds the page
// draws from it.

export interface Tile {
  app: string;
  journey: string;
  state: "waiting" | "recording" | "playing" | "done" | "failed";
  people: number;
  p95: number;
  errors: Record<string, number>;
  note?: string;
  seq: number;
  frame?: string;
}

export interface Point {
  t: number;
  people: number;
  calls: number;
  p95: number;
  errors: number;
  loop?: number;
  heapMb?: number;
  cpu?: number;
  inFlight?: number;
  httpP95?: number;
}

export interface Wall {
  t: number;
  kind: "p95" | "errors" | "memory";
  what: string;
  people: number;
}

export interface WallAnswer {
  run: string;
  found: boolean;
  live: boolean;
  started?: number;
  ended?: number;
  ramp?: number;
  hold?: number;
  goal?: { p95Ms: number; errors: number };
  tiles: Tile[];
  pulse: Point[];
  walls: Wall[];
  held?: boolean;
  stopped?: string;
}

/** The grid's columns, at most: 8, as 24 tiles are 8×3. */
export const COLUMNS = 8;

/** "180 ms", "2.4 s". */
export function ms(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n)} ms`;
}

/** "4:05" from seconds. */
export function clock(s: number): string {
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
}

export function errorCount(e: Record<string, number>): number {
  return Object.values(e).reduce((a, b) => a + b, 0);
}

/** A series' points as an SVG polyline's, in a `w`×`h` box. */
export function linePoints(values: ReadonlyArray<number | undefined>, w: number, h: number): string {
  const xs = values.map((v, i) => [i, v] as const).filter((p): p is readonly [number, number] => p[1] !== undefined);
  if (!xs.length) return "";
  const max = Math.max(1, ...xs.map((p) => p[1]));
  const n = Math.max(1, values.length - 1);
  return xs.map(([i, v]) => `${((i / n) * w).toFixed(1)},${(h - (v / max) * h).toFixed(1)}`).join(" ");
}

/**
 * THE WALL, live (plans/scale-tests.md item 6): what the `strut/scale`
 * page shows of a scale run while it goes — each tile's newest frame and
 * its journey's numbers, the run's seconds (the pulse's lines) and its
 * walls — read through `app/scale-wall`.
 *
 * An app's page connects nowhere (its CSP's `connect-src` is `data:` and
 * `blob:`): it reaches strut only through its bridge, `step_run`. So a
 * tile's frames, JPEG on paint at most `STREAM_FPS` a second at the source
 * (BrowserService `screencast`), reach the page as a read that waits: the
 * page says the frame it has of each tile (`seen`), and the read answers
 * once a tile has a newer one or a second has passed — only the newer
 * frames, each a `data:` URL the page's `img-src` takes.
 *
 * In memory: a restart forgets it, and the step's output keeps the
 * numbers. The last `ENDED_KEPT` ended runs stay readable.
 */
import type { PulsePoint, Wall } from "./walls.js";

/** What `app/scale` and `app/scale-wall` answer on a strut with scale runs
 *  off (every box, by default: they start from a person's own machine). */
export const SCALE_OFF = "Scale runs are off on this strut (STRUT_SCALE=1 turns them on)";

/** Tiles on the wall, at most: its 8×3 grid. */
export const SCALE_JOURNEYS_MAX = 24;
/** Copies a tile replays behind its phone, at most. */
export const SCALE_COPIES_MAX = 40;
/** Ended runs kept for their wall. */
export const ENDED_KEPT = 5;
/** The longest a read waits for a new frame or second. */
export const WALL_WAIT_MAX_MS = 5_000;
/** A wall page that has not read for this long holds no focus any more. */
export const VIEWER_GONE_MS = 10_000;

export type TileState = "waiting" | "recording" | "playing" | "done" | "failed";

/** One tile as the page draws it. */
export interface WallTile {
  app: string;
  journey: string;
  state: TileState;
  /** People who have played it so far, its p95 (ms) and errors by kind. */
  people: number;
  p95: number;
  errors: Record<string, number>;
  /** Why a tile stopped, in a line. */
  note?: string;
  /** The newest frame's number; 0 before the first. */
  seq: number;
}

/** What `app/scale-wall` answers. */
export interface WallAnswer {
  run: string;
  /** The run is known here (live, or one of the last ended). */
  found: boolean;
  live: boolean;
  /** Epoch ms. */
  started?: number;
  ended?: number;
  ramp?: number;
  hold?: number;
  goal?: { p95Ms: number; errors: number };
  /** The tiles, each with `frame` (a `data:image/jpeg` URL) when newer than the `seen` asked with. */
  tiles: Array<WallTile & { frame?: string }>;
  /** The seconds after `since`. */
  pulse: PulsePoint[];
  walls: Wall[];
  held?: boolean;
  stopped?: string;
}

interface Kept {
  run: string;
  started: number;
  ended?: number;
  ramp: number;
  hold: number;
  goal?: { p95Ms: number; errors: number };
  tiles: WallTile[];
  frames: Array<Buffer | undefined>;
  pulse: PulsePoint[];
  walls: Wall[];
  held?: boolean;
  stopped?: string;
  waiters: Set<() => void>;
  /** Each wall page reading (`viewer`) and the tile it has focused. */
  viewers: Map<string, { tile?: number; at: number }>;
  focused: Set<number>;
  watchers: Map<number, Set<(focused: boolean) => void>>;
}

/** One run's wall, as the run writes it. */
export interface LiveWall {
  frame(tile: number, jpeg: Buffer): void;
  tile(tile: number, patch: Partial<Omit<WallTile, "seq" | "app" | "journey">>): void;
  second(p: PulsePoint): void;
  walls(walls: Wall[]): void;
  end(o: { held: boolean; stopped?: string; walls: Wall[] }): void;
  /** A wall page has the tile focused: its phone streams at full size. */
  focused(tile: number): boolean;
  /** Told each time `focused(tile)` changes; answers how to stop. */
  onFocus(tile: number, fn: (focused: boolean) => void): () => void;
}

export interface ScaleWalls {
  open(run: string, o: { tiles: Array<{ app: string; journey: string }>; ramp: number; hold: number; goal?: { p95Ms: number; errors: number } }): LiveWall;
  /** The wall as it stands: tiles with frames newer than `seen`, seconds
   *  after `since`; with `wait`, once something is newer (at most `wait` ms).
   *  `viewer` (a page's own id) has `focus` focused, or none. */
  read(run: string, q?: { seen?: readonly number[]; since?: number; wait?: number; viewer?: string; focus?: number }): Promise<WallAnswer>;
}

export function createWalls(): ScaleWalls {
  const runs = new Map<string, Kept>();
  const wake = (k: Kept) => {
    for (const w of k.waiters) w();
    k.waiters.clear();
  };
  /** The tiles any page still reading has focused; each change told. */
  const refocus = (k: Kept, now: number) => {
    for (const [v, r] of k.viewers) if (now - r.at > VIEWER_GONE_MS) k.viewers.delete(v);
    const want = new Set<number>();
    for (const r of k.viewers.values()) if (r.tile !== undefined && k.tiles[r.tile]) want.add(r.tile);
    const tell = (i: number, on: boolean) => {
      for (const fn of k.watchers.get(i) ?? []) fn(on);
    };
    for (const i of want) if (!k.focused.has(i)) (k.focused.add(i), tell(i, true));
    for (const i of [...k.focused]) if (!want.has(i)) (k.focused.delete(i), tell(i, false));
  };
  const fresh = (k: Kept, seen: readonly number[], since: number) =>
    !!k.ended || k.tiles.some((t, i) => t.seq > (seen[i] ?? 0)) || k.pulse.some((p) => p.t > since);
  const answer = (k: Kept, seen: readonly number[], since: number): WallAnswer => ({
    run: k.run,
    found: true,
    live: !k.ended,
    started: k.started,
    ...(k.ended ? { ended: k.ended } : {}),
    ramp: k.ramp,
    hold: k.hold,
    ...(k.goal ? { goal: k.goal } : {}),
    tiles: k.tiles.map((t, i) => {
      const jpeg = k.frames[i];
      return { ...t, errors: { ...t.errors }, ...(jpeg && t.seq > (seen[i] ?? 0) ? { frame: `data:image/jpeg;base64,${jpeg.toString("base64")}` } : {}) };
    }),
    pulse: k.pulse.filter((p) => p.t > since),
    walls: k.walls,
    ...(k.held !== undefined ? { held: k.held } : {}),
    ...(k.stopped ? { stopped: k.stopped } : {}),
  });

  return {
    open(run, o) {
      const k: Kept = {
        run,
        started: Date.now(),
        ramp: o.ramp,
        hold: o.hold,
        ...(o.goal ? { goal: o.goal } : {}),
        tiles: o.tiles.map((t) => ({ app: t.app, journey: t.journey, state: "waiting", people: 0, p95: 0, errors: {}, seq: 0 })),
        frames: o.tiles.map(() => undefined),
        pulse: [],
        walls: [],
        waiters: new Set(),
        viewers: new Map(),
        focused: new Set(),
        watchers: new Map(),
      };
      runs.set(run, k);
      return {
        frame(i, jpeg) {
          if (k.ended || !k.tiles[i]) return;
          k.frames[i] = jpeg;
          k.tiles[i]!.seq++;
          wake(k);
        },
        tile(i, patch) {
          const t = k.tiles[i];
          if (t) Object.assign(t, patch);
        },
        second(p) {
          k.pulse.push(p);
          refocus(k, Date.now());
          wake(k);
        },
        walls(w) {
          k.walls = w;
        },
        end(r) {
          if (k.ended) return;
          k.ended = Date.now();
          k.held = r.held;
          k.walls = r.walls;
          if (r.stopped) k.stopped = r.stopped;
          wake(k);
          k.watchers.clear();
          const ended = [...runs.values()].filter((x) => x.ended).sort((a, b) => a.ended! - b.ended!);
          for (const x of ended.slice(0, Math.max(0, ended.length - ENDED_KEPT))) runs.delete(x.run);
        },
        focused: (i) => k.focused.has(i),
        onFocus(i, fn) {
          const set = k.watchers.get(i) ?? new Set();
          k.watchers.set(i, set.add(fn));
          return () => void set.delete(fn);
        },
      };
    },
    async read(run, q = {}) {
      const k = runs.get(run);
      if (!k) return { run, found: false, live: false, tiles: [], pulse: [], walls: [] };
      if (q.viewer && !k.ended) {
        k.viewers.set(q.viewer, { ...(q.focus !== undefined ? { tile: q.focus } : {}), at: Date.now() });
        refocus(k, Date.now());
      }
      const seen = q.seen ?? [];
      const since = q.since ?? -1;
      const wait = Math.min(Math.max(0, q.wait ?? 0), WALL_WAIT_MAX_MS);
      if (wait && !fresh(k, seen, since)) {
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            k.waiters.delete(done);
            resolve();
          };
          const timer = setTimeout(done, wait);
          k.waiters.add(done);
        });
      }
      return answer(k, seen, since);
    },
  };
}

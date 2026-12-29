// strut/scale (plans/scale-tests.md item 6): a scale run's WALL. Each
// journey's phone, live, in an 8×3 grid, with its people, p95 and errors;
// the box's pulse second by second under it; the walls the run hit. The run
// comes in the page's input (`{ run }`).
//
// The page connects nowhere: every read is `app/scale-wall`, which answers
// once a tile has a newer frame than the one the page holds (`seen`) or a
// second has passed (`wait`). A tile's frame is a data: URL.
//
// A tile clicked is FOCUSED: drawn full height on the left, its phone
// streamed at full size while this page reads (`viewer`, `focus`). Clicked
// again it is not; another clicked takes its place.
import { useEffect, useRef, useState } from "react";
import { useStrutClient, useToolInput } from "@strut/kit";
import { COLUMNS, clock, errorCount, linePoints, ms, type Point, type Tile, type WallAnswer } from "./lib/wall";

const WAIT_MS = 1000;
/** A tile is never narrower than this: fewer columns instead. */
const TILE_MIN = "96px";

export default function App() {
  const run = useToolInput<{ run?: string }>()?.run;
  const client = useStrutClient();
  const [wall, setWall] = useState<Omit<WallAnswer, "tiles" | "pulse">>();
  const [tiles, setTiles] = useState<Tile[]>([]);
  const [points, setPoints] = useState<Point[]>([]);
  const [focus, setFocus] = useState<number>();
  const focusRef = useRef<number>();
  focusRef.current = focus;
  const [viewer] = useState(() => Math.random().toString(36).slice(2));

  useEffect(() => {
    if (!run) return;
    let stop = false;
    const seen: number[] = [];
    const frames: Array<string | undefined> = [];
    let since = -1;
    let all: Point[] = [];
    void (async () => {
      while (!stop) {
        let a: WallAnswer;
        try {
          const f = focusRef.current;
          a = await client.run<WallAnswer>("app/scale-wall", { run, seen, since, wait: WAIT_MS, viewer, ...(f !== undefined ? { focus: f } : {}) });
        } catch {
          await new Promise((r) => setTimeout(r, 2000));
          continue;
        }
        if (stop) return;
        a.tiles.forEach((t, i) => {
          if (t.frame) {
            frames[i] = t.frame;
            seen[i] = t.seq;
          }
        });
        if (a.pulse.length) {
          all = [...all, ...a.pulse];
          since = a.pulse[a.pulse.length - 1]!.t;
        }
        const { tiles: _t, pulse: _p, ...rest } = a;
        setWall(rest);
        setTiles(a.tiles.map((t, i) => ({ ...t, frame: frames[i] })));
        setPoints(all);
        if (!a.found || !a.live) return;
      }
    })();
    return () => {
      stop = true;
    };
  }, [run, client, viewer]);

  if (!run) return <Empty text="No run" />;
  if (!wall) return <Empty text="Loading" />;
  if (!wall.found) return <Empty text="Not running here" />;

  const last = points[points.length - 1];
  const elapsed = wall.started ? ((wall.ended ?? Date.now()) - wall.started) / 1000 : 0;
  const status = wall.live ? "Live" : wall.held ? "Held" : "Stopped";
  const focused = focus !== undefined ? tiles[focus] : undefined;
  const toggle = (i: number) => setFocus((f) => (f === i ? undefined : i));
  return (
    <div className="flex min-h-screen gap-4 bg-background p-4 text-foreground">
      {focused && <FocusView tile={focused} onClick={() => setFocus(undefined)} />}
      <div className="flex min-w-0 flex-1 flex-col gap-4">
      <header className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <h1 className="text-lg font-semibold" data-testid="wall-status">
          {status}
        </h1>
        <span className="text-sm text-muted-foreground tabular-nums">{clock(elapsed)}</span>
        {last && (
          <span className="text-sm tabular-nums" data-testid="wall-now">
            {last.people} people · p95 {ms(last.p95)} · {last.errors} errors
          </span>
        )}
        {wall.goal && <span className="text-sm text-muted-foreground">goal p95 {ms(wall.goal.p95Ms)}, {wall.goal.errors} errors</span>}
        {wall.stopped && <span className="text-sm text-destructive">{wall.stopped}</span>}
      </header>

      {/* Up to 8 columns, fewer where a tile would be narrower than TILE_MIN (beside a chat). */}
      <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(auto-fill, minmax(max(${TILE_MIN}, calc((100% - ${COLUMNS - 1} * 0.5rem) / ${COLUMNS})), 1fr))` }} data-testid="wall-grid">
        {tiles.map((t, i) => (
          <TileView key={i} tile={t} active={i === focus} onClick={() => toggle(i)} />
        ))}
      </div>

      <section className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-6" data-testid="wall-pulse">
        <Line label="people" values={points.map((p) => p.people)} last={last?.people} />
        <Line label="p95" values={points.map((p) => p.p95)} last={last ? ms(last.p95) : undefined} />
        <Line label="errors" values={points.map((p) => p.errors)} last={last?.errors} />
        <Line label="loop p99" values={points.map((p) => p.loop)} last={last?.loop !== undefined ? ms(last.loop) : undefined} />
        <Line label="heap" values={points.map((p) => p.heapMb)} last={last?.heapMb !== undefined ? `${last.heapMb} MB` : undefined} />
        <Line label="CPU" values={points.map((p) => p.cpu)} last={last?.cpu !== undefined ? `${last.cpu}%` : undefined} />
      </section>

      {wall.walls.length > 0 && (
        <section className="flex flex-col gap-1" data-testid="wall-walls">
          <h2 className="text-sm font-semibold">Walls</h2>
          {wall.walls.map((w, i) => (
            <div key={i} className="text-sm tabular-nums">
              <span className="text-muted-foreground">{clock(w.t)}</span> {w.what}
            </div>
          ))}
        </section>
      )}
      </div>
    </div>
  );
}

/** A focused tile: full height on the left, as long as the window is tall,
 *  and at most half its width, so the grid keeps room beside a chat. */
function FocusView({ tile, onClick }: { tile: Tile; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="sticky top-4 flex shrink-0 flex-col gap-1 self-start text-left" style={{ width: "min(calc((100vh - 4.5rem) * 390 / 844), 50vw)" }} data-testid="wall-focus">
      <Screen tile={tile} className="aspect-[390/844]" />
      <Numbers tile={tile} big />
    </button>
  );
}

function TileView({ tile, active, onClick }: { tile: Tile; active: boolean; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} aria-pressed={active} className="flex min-w-0 flex-col gap-1 text-left" data-testid="wall-tile">
      <Screen tile={tile} className={`aspect-[390/844] ${active ? "ring-2 ring-primary" : ""}`} />
      <Numbers tile={tile} />
    </button>
  );
}

function Screen({ tile, className = "", style }: { tile: Tile; className?: string; style?: Record<string, string> }) {
  return (
    <div className={`relative w-full overflow-hidden rounded-md border bg-muted ${className}`} style={style}>
      {tile.frame ? (
        <img src={tile.frame} alt={tile.journey} className="h-full w-full object-cover object-top" />
      ) : (
        <div className="flex h-full items-center justify-center p-1 text-center text-xs text-muted-foreground">{tile.state === "failed" ? tile.note ?? "Failed" : tile.state === "recording" ? "Recording" : "Waiting"}</div>
      )}
    </div>
  );
}

function Numbers({ tile, big = false }: { tile: Tile; big?: boolean }) {
  const errors = errorCount(tile.errors);
  return (
    <>
      <div className={`flex items-baseline justify-between gap-1 ${big ? "text-sm" : "text-xs"}`}>
        <span className="truncate font-medium" title={`${tile.app}/${tile.journey}`}>
          {tile.journey}
        </span>
        <span className="flex shrink-0 items-center gap-0.5 text-muted-foreground tabular-nums" title="people">
          <svg viewBox="0 0 16 16" className="h-3 w-3" fill="currentColor" aria-hidden="true">
            <circle cx="8" cy="5" r="3" />
            <path d="M2 15c0-3.3 2.7-6 6-6s6 2.7 6 6z" />
          </svg>
          {tile.people}
        </span>
      </div>
      <div className={`flex flex-wrap gap-x-2 text-muted-foreground tabular-nums ${big ? "text-xs" : "text-[11px]"}`}>
        <span className="whitespace-nowrap">p95 {ms(tile.p95)}</span>
        <span className={`whitespace-nowrap ${errors ? "text-destructive" : ""}`}>{errors} errors</span>
      </div>
    </>
  );
}

function Line({ label, values, last }: { label: string; values: ReadonlyArray<number | undefined>; last?: number | string }) {
  const w = 160;
  const h = 40;
  return (
    <div className="flex flex-col gap-1 rounded-md border p-2">
      <div className="flex items-baseline justify-between gap-1 text-xs">
        <span className="whitespace-nowrap text-muted-foreground">{label}</span>
        <span className="whitespace-nowrap tabular-nums">{last ?? "–"}</span>
      </div>
      <svg viewBox={`0 0 ${w} ${h}`} className="h-10 w-full" preserveAspectRatio="none">
        <polyline points={linePoints(values, w, h)} fill="none" stroke="currentColor" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
      </svg>
    </div>
  );
}

function Empty({ text }: { text: string }) {
  return <div className="flex min-h-screen items-center justify-center text-sm text-muted-foreground">{text}</div>;
}

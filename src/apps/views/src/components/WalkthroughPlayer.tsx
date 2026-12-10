// A recording `browser/walkthrough` made (plans/live-artifacts.md §4) —
// one picture per captioned step and a `walkthrough.json` naming them —
// played back like a video. Hive's walkthrough viewer, ported onto
// `run/files`: the page cannot load a server's URL (its CSP allows
// `img-src data: blob:` only), so the manifest and every frame come through
// that one step, a frame as a `data:` URL. Frames are read when wanted —
// the one shown and its neighbours first, a filmstrip thumbnail once it
// scrolls into view — and each is read once (react-query keeps it).
import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from "react";
import {
  AppWindow, ArrowDownUp, ArrowLeft, Camera, CircleCheck, CircleX, Clock, Keyboard, MousePointerClick, Pause, Play, RotateCw, SquareDashed, Upload, UserRound, WifiOff, type LucideIcon,
} from "lucide-react";
import { parseWalkthrough, type Walkthrough, type WalkthroughFrame } from "@strut/kit";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { errorText } from "../lib/format";
import { imageSize } from "../lib/png";
import { dataUrl, relPath, useRunFile, type RunFile } from "../lib/run-file";
import {
  RECORDING_POLL_MS, STEP_MS, centerScroll, frameIndex, isTall, keyStep, pickFrame, playBeat, playFrom, recordingHost, scrollBehavior, servedPath, statusText, stepLine, stepSegments, stripScroll,
  type StepChip, type StepIcon, type StepLine,
} from "../lib/walkthrough-player";

export type WalkthroughMode = "full" | "compact" | "thumb";

export interface WalkthroughPlayerProps {
  /** The run whose recording to play — read through `run/files` (the importing app's grant). */
  workflow: string;
  runId: string;
  /** The manifest (`…/walkthrough.json`): the served path a step's output names (`/jobs/<job>/files/…`, `/artifacts/<runId>/…`), or relative to the run's files. */
  path: string;
  /** `full` (the default): the frame, its page, play and the slider, a filmstrip, ← → while the player has focus.
   *  `compact`: no filmstrip and no keys, for inside a claim. `thumb`: the newest frame with a play mark. */
  mode?: WalkthroughMode;
  /** A thumb's click: open the recording where it plays. */
  onOpen?: () => void;
  /** Play this manifest instead of reading it (and never read it again). */
  file?: RunFile;
  /** What the recording is of (a journey's claim and verdict): above it, or
   *  beside a phone's frame at the top of the column. */
  head?: ReactNode;
  className?: string;
}

/**
 * A walkthrough played back: Play shows a frame every 800 ms (at the end it
 * starts over), the slider is drawn over a bar of one segment per step,
 * under the frame its number, its caption (a journey's step drawn instead:
 * `stepLine`) and page, and a filmstrip to jump to
 * any frame. A recording still being made is read again every 3 s and the
 * player follows its newest frame until the reader picks one. A frame where
 * the recording failed is outlined red with the reason. A phone's frames
 * (`isTall`) are drawn at their own shape, as tall as the player allows,
 * with the head, the step, the list of steps and the controls in a column
 * beside them — stacked under them when the player is narrower than 620px.
 */
export function WalkthroughPlayer({ workflow, runId, path, mode = "full", onOpen, file: given, head, className }: WalkthroughPlayerProps) {
  const q = useRunFile(workflow, runId, relPath(path), given);
  const served = servedPath(path, runId);
  const text = q.data?.text;
  const w = useMemo(() => (text === undefined ? null : parseWalkthrough(text, served)), [text, served]);
  // Rewritten after every frame while it records: read it again until it says otherwise. A failed read keeps what was read.
  const recording = w?.status === "recording" && !given;
  const { refetch } = q;
  useEffect(() => {
    if (!recording) return;
    const t = setInterval(() => void refetch(), RECORDING_POLL_MS);
    return () => clearInterval(t);
  }, [recording, refetch]);

  if (mode === "thumb") return <Thumb workflow={workflow} runId={runId} w={w} pending={q.isPending} onOpen={onOpen} className={className} />;
  const alone = (body: ReactNode) => (head ? <div className={cn("flex flex-col gap-2", className)}>{head}{body}</div> : body);
  if (q.data === undefined) {
    if (q.isError) return alone(<p className={cn("text-sm text-destructive", !head && className)}>{errorText(q.error)}</p>);
    return alone(<Skeleton className={cn("aspect-video w-full", !head && className)} />);
  }
  if (!q.data) return alone(<p className={cn("text-sm text-muted-foreground", !head && className)}>No recording at {relPath(path)} in run {runId}.</p>);
  if (!w) return alone(<pre className={cn("rounded-md border p-3 font-mono text-xs whitespace-pre-wrap", !head && className)}>{text ?? `A ${q.data.mediaType} file, not a recording.`}</pre>);
  return <Player workflow={workflow} runId={runId} w={w} compact={mode === "compact"} head={head} className={className} />;
}

/** The native range, drawn as a round thumb over the step bar behind it. */
const RANGE = cn(
  "relative block h-3 w-full cursor-pointer appearance-none rounded-full bg-transparent outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
  "[&::-webkit-slider-runnable-track]:h-3 [&::-webkit-slider-runnable-track]:bg-transparent",
  "[&::-webkit-slider-thumb]:size-3 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:border [&::-webkit-slider-thumb]:border-primary [&::-webkit-slider-thumb]:bg-background [&::-webkit-slider-thumb]:shadow",
  "[&::-moz-range-track]:bg-transparent [&::-moz-range-progress]:bg-transparent",
  "[&::-moz-range-thumb]:size-3 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border [&::-moz-range-thumb]:border-primary [&::-moz-range-thumb]:bg-background [&::-moz-range-thumb]:shadow",
);

/** A click on the controls stays in the player, so a card it sits in does not open or fold. */
const keep = (e: MouseEvent) => e.stopPropagation();

/** One frame's file, or nothing to read when there is no frame. */
function useFrame(workflow: string, runId: string, frame: WalkthroughFrame | undefined, enabled = true) {
  return useRunFile(workflow, runId, frame ? relPath(frame.path) : "", undefined, enabled);
}

/** A frame's picture, or null while it is not read — or cannot be drawn (missing, cut at the cap). */
const srcOf = (f: RunFile | null | undefined) => (f && !f.truncated ? dataUrl(f) : null);

/** A phone's frame and the column beside it: one height, so the column's list scrolls inside it. */
const TALL_H = "h-[min(62vh,32rem)] @min-[620px]:h-[min(72vh,40rem)]";
/** Wide enough for the frame and a column beside it. */
const SIDE = "@min-[620px]:order-none";

function Player({ workflow, runId, w, compact, head, className }: { workflow: string; runId: string; w: Walkthrough; compact: boolean; head?: ReactNode; className?: string }) {
  const count = w.frames.length;
  const recording = w.status === "recording";
  const host = recordingHost(w.url);
  // null: following the newest frame while it records, until the reader picks one; a finished one opens on frame 1.
  const [at, setAt] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const i = frameIndex(at, count, recording);
  const frame = w.frames[i];
  // A journey's frame: its step drawn in place of the caption's JSON.
  const before = w.frames[i - 1];
  const line = frame ? stepLine(frame.step, { failed: !!frame.failed, ...(frame.ms !== undefined && before?.ms !== undefined ? { waitedMs: frame.ms - before.ms } : {}) }) : null;
  // The frame shown, then the next and the one before, so a step or a beat of play finds its picture read.
  const cur = useFrame(workflow, runId, frame);
  const next = useFrame(workflow, runId, w.frames[i + 1]);
  useFrame(workflow, runId, w.frames[i - 1]);
  const nextRead = !w.frames[i + 1] || next.data !== undefined || next.isError;
  const pick = (n: number) => setAt(pickFrame(n, count, recording));

  // Playing: the next frame every STEP_MS — once its picture is read — until the last.
  useEffect(() => {
    if (!playing || !nextRead) return;
    const t = setTimeout(() => {
      const beat = playBeat(i, count);
      setAt(pickFrame(beat.at, count, recording));
      if (!beat.playing) setPlaying(false);
    }, STEP_MS);
    return () => clearTimeout(t);
  }, [playing, nextRead, i, count, recording]);
  const togglePlay = () => {
    if (!playing) setAt(playFrom(i, count));
    setPlaying(!playing);
  };

  // ← → step while the player has focus — never the whole page's keys: a page may show several players.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const n = keyStep(e.key, i, count);
    if (n === null) return;
    e.preventDefault(); // the slider, when it has the focus, would step a second time
    pick(n);
  };

  // While the next picture is read, the last one stays up, dimmed, rather than a blank.
  const src = srcOf(cur.data);
  const [held, setHeld] = useState<string | null>(null);
  useEffect(() => {
    if (src) setHeld(src);
  }, [src]);
  // A phone's recording: the first frame read with a size says so for the whole recording (one viewport).
  const read = cur.data?.base64;
  const [size, setSize] = useState<{ width: number; height: number } | undefined>(undefined);
  useEffect(() => {
    if (size || !read) return;
    const s = imageSize(read);
    if (s) setSize(s);
  }, [size, read]);
  const tall = isTall(size);

  const unread = cur.isError ? errorText(cur.error) : cur.data === null ? "This frame's picture is not there." : cur.data?.truncated ? `This frame is ${Math.round(cur.data.bytes / 1024)} KB, too big to show here.` : null;

  // The filmstrip keeps the frame shown in view as it plays or follows.
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const s = strip.current;
    const el = s?.children[i] as HTMLElement | undefined;
    if (!s || !el) return;
    const to = stripScroll(el.offsetLeft, el.offsetWidth, s.scrollLeft, s.clientWidth);
    if (to !== s.scrollLeft) s.scrollLeft = to;
  }, [i, count]);

  // Beside a phone's frame, the list of steps keeps the one shown in its middle: a glide a step at a
  // time while it plays, straight there on a jump. Only the list scrolls — the step shown, its chips
  // and the controls sit outside it and never move.
  const trail = useRef<HTMLOListElement>(null);
  const trailAt = useRef<number | null>(null);
  useEffect(() => {
    const t = trail.current;
    const el = t?.children[i] as HTMLElement | undefined;
    if (!t || !el) return;
    const to = centerScroll(el.offsetTop, el.offsetHeight, t.clientHeight, t.scrollHeight);
    if (to !== t.scrollTop) t.scrollTo({ top: to, behavior: scrollBehavior(trailAt.current, i) });
    trailAt.current = i;
  }, [i, count, tall]);

  const titleRow = !compact && (
    <div className="flex items-baseline gap-2 text-xs">
      <span className="min-w-0 truncate font-medium">{w.title ?? "Walkthrough"}</span>
      {host && <span className="min-w-0 truncate text-muted-foreground">{host}</span>}
      {w.browser && (
        <span data-testid="walkthrough-browser" className="min-w-0 truncate text-muted-foreground" title={w.browser}>
          {w.browser}
        </span>
      )}
      {w.status && (
        <span data-testid="walkthrough-status" className={cn("ml-auto shrink-0 text-muted-foreground", w.status === "stopped" && "text-destructive")}>
          {statusText(w.status)}
        </span>
      )}
    </div>
  );
  const picture = frame && (
    src ? (
      <img src={src} alt={frame.caption} className={tall ? "size-full object-contain" : "max-h-full max-w-full object-contain"} />
    ) : unread ? (
      <p className="p-3 text-xs text-muted-foreground">{unread}</p>
    ) : held ? (
      <img src={held} alt="" aria-hidden className={cn(tall ? "size-full" : "max-h-full max-w-full", "object-contain opacity-50")} />
    ) : (
      <Skeleton className="size-full rounded-none" />
    )
  );
  const stepRow = frame && (
    <div className={cn("flex items-baseline gap-2", tall ? "text-sm" : "text-xs")}>
      <span data-testid="walkthrough-count" className="shrink-0 tabular-nums text-muted-foreground">
        {i + 1} / {count}
      </span>
      {line ? (
        <StepLineView line={line} failed={!!frame.failed} caption={frame.caption} />
      ) : (
        <span className={cn("min-w-0 flex-1 font-medium", !tall && "truncate")} title={frame.caption}>
          {frame.caption}
        </span>
      )}
      {!compact && frame.pageUrl && (
        <span className="max-w-[40%] truncate text-muted-foreground" title={frame.pageUrl}>
          {frame.pageUrl}
        </span>
      )}
    </div>
  );
  const failedLine = frame?.failed && <p className="text-xs text-destructive">{frame.failed}</p>;
  const empty = !frame && <p className="py-6 text-center text-xs text-muted-foreground">{recording ? "Recording — no frames yet." : "The recording has no frames."}</p>;
  const controls = count > 1 && (
    <div className={cn("flex items-center gap-1.5", tall && cn("order-4 shrink-0", SIDE, "@min-[620px]:mt-auto"))} onClick={keep}>
      <button
        type="button"
        aria-label={playing ? "Pause" : "Play"}
        onClick={togglePlay}
        className="flex size-6 shrink-0 items-center justify-center rounded-full text-brand hover:bg-muted"
      >
        {playing ? <Pause className="size-3.5 fill-current" /> : <Play className="size-3.5 fill-current" />}
      </button>
      <div className="relative min-w-0 flex-1">
        {/* A segment per step, two shades of the brand alternating, the ones still ahead faded; inset by the thumb's radius so its ends meet the first and last frame. */}
        <div data-testid="walkthrough-steps" aria-hidden className="pointer-events-none absolute inset-x-1.5 top-1/2 flex h-1.5 -translate-y-1/2 overflow-hidden rounded-full">
          {stepSegments(count, i).map((s, n) => (
            <span key={n} className={cn("flex-1", s.dark ? "bg-primary" : "bg-primary/70", s.ahead && "opacity-40")} />
          ))}
        </div>
        <input type="range" min={0} max={count - 1} value={i} aria-label="Frame" onChange={(e) => pick(Number(e.target.value))} className={RANGE} />
      </div>
    </div>
  );
  const allFailed = !compact && w.failed.length > 0 && !w.frames.some((f) => f.failed) && <p className={cn("text-xs text-destructive", tall && cn("order-5", SIDE))}>{w.failed.join(" · ")}</p>;
  const root = {
    "data-testid": "walkthrough",
    "data-mode": compact ? "compact" : "full",
    "data-shape": tall ? "tall" : "wide",
    role: "group",
    "aria-label": w.title ?? "Walkthrough",
    tabIndex: compact ? undefined : 0,
    onKeyDown: compact ? undefined : onKeyDown,
  } as const;
  const focus = "rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/50";

  // A phone's: the frame at its own shape, the rest in a column beside it — under it when narrow.
  if (tall && frame) {
    return (
      <div {...root} className={cn("@container", focus, className)}>
        <div className="flex flex-col gap-2 @min-[620px]:flex-row @min-[620px]:gap-5">
          <div
            style={size ? { aspectRatio: `${size.width} / ${size.height}` } : undefined}
            className={cn(
              "order-2 flex max-w-full shrink-0 items-center justify-center self-center overflow-hidden rounded-md border bg-muted/40 @min-[620px]:self-start",
              SIDE,
              TALL_H,
              frame.failed && "border-destructive/60",
            )}
          >
            {picture}
          </div>
          <div className={cn("contents @min-[620px]:flex @min-[620px]:min-w-0 @min-[620px]:flex-1 @min-[620px]:flex-col @min-[620px]:gap-3", "@min-[620px]:h-[min(72vh,40rem)]")}>
            {(head || titleRow) && (
              <div className={cn("order-1 flex shrink-0 flex-col gap-1", SIDE)}>
                {head}
                {titleRow}
              </div>
            )}
            <div className={cn("order-3 flex shrink-0 flex-col gap-1", SIDE)}>
              {stepRow}
              {failedLine}
            </div>
            {count > 1 && (
              <ol
                ref={trail}
                data-testid="walkthrough-trail"
                className="relative hidden min-h-0 flex-1 overflow-y-auto border-t pt-2 text-xs @min-[620px]:block"
                onClick={keep}
              >
                {w.frames.map((f, n) => (
                  <TrailRow key={`${n}:${f.path}`} frame={f} n={n} active={n === i} onPick={() => pick(n)} />
                ))}
              </ol>
            )}
            {controls}
            {allFailed}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div {...root} className={cn("flex flex-col gap-2", focus, className)}>
      {head}
      {titleRow}
      {frame ? (
        <>
          <div
            className={cn(
              "flex aspect-video w-full items-center justify-center overflow-hidden rounded-md border bg-muted/40",
              compact && "max-h-56",
              frame.failed && "border-destructive/60",
            )}
          >
            {picture}
          </div>
          {stepRow}
          {failedLine}
        </>
      ) : (
        empty
      )}
      {controls}
      {!compact && count > 1 && (
        <div ref={strip} className="relative flex gap-1 overflow-x-auto pb-1" onClick={keep}>
          {w.frames.map((f, n) => (
            <FilmFrame key={`${n}:${f.path}`} workflow={workflow} runId={runId} frame={f} n={n} active={n === i} onPick={() => pick(n)} />
          ))}
        </div>
      )}
      {allFailed}
    </div>
  );
}

/** A step in the list beside a phone's frame: its number and its line; the one shown lit, a click shows it. */
function TrailRow({ frame, n, active, onPick }: { frame: WalkthroughFrame; n: number; active: boolean; onPick: () => void }) {
  return (
    <li>
      <button
        type="button"
        aria-current={active || undefined}
        onClick={onPick}
        className={cn(
          "flex w-full gap-2 rounded px-1.5 py-0.5 text-left text-muted-foreground hover:bg-muted/60",
          active && "bg-muted text-foreground",
          frame.failed && "text-destructive",
        )}
      >
        <span className="w-6 shrink-0 text-right tabular-nums">{n + 1}</span>
        <WalkthroughStep frame={frame} className="min-w-0 flex-1" />
      </button>
    </li>
  );
}

const STEP_ICONS: Record<StepIcon, LucideIcon> = {
  check: CircleCheck, tap: MousePointerClick, type: Keyboard, camera: Camera, wait: Clock, open: AppWindow, scroll: ArrowDownUp,
  back: ArrowLeft, person: UserRound, reload: RotateCw, network: WifiOff, upload: Upload,
};

/** A recording's frame in words, as the player draws it under the frame:
 *  its journey step, else its caption. For a picture of one frame shown on
 *  its own (Jamie's live tile); `className` sets how many lines it may take. */
export function WalkthroughStep({ frame, className }: { frame: Pick<WalkthroughFrame, "caption" | "step" | "failed">; className?: string }) {
  const line = stepLine(frame.step, { failed: !!frame.failed });
  if (line) return <StepLineView line={line} failed={!!frame.failed} caption={frame.caption} className={className} />;
  return (
    <span title={frame.caption} className={cn("min-w-0 font-medium leading-5", className)}>
      {frame.caption}
    </span>
  );
}

/** A journey's step under its frame: its icon (a check's tick, a cross where
 *  the recording stopped), its words and its chips, flowing onto more lines
 *  when they do not fit, so nothing is cut off. Hovered, it gives the step as
 *  the journey file writes it. */
function StepLineView({ line, failed, caption, className }: { line: StepLine; failed: boolean; caption: string; className?: string }) {
  const Icon = failed ? CircleX : STEP_ICONS[line.icon];
  return (
    <span data-testid="walkthrough-step" title={caption} className={cn("min-w-0 flex-1 leading-5 wrap-anywhere", className)}>
      <Icon aria-hidden className={cn("mr-1.5 inline size-3.5 align-[-3px]", failed ? "text-destructive" : line.check ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground")} />
      <span className={cn("font-medium", failed ? "text-destructive" : line.check && "text-emerald-700 dark:text-emerald-300")}>{line.lead}</span>
      {line.chips.map((c, n) => (
        <Fragment key={n}>
          {" "}
          <Chip chip={c} />
        </Fragment>
      ))}
      {line.note && <span className="text-muted-foreground"> {line.note}</span>}
    </span>
  );
}

function Chip({ chip }: { chip: StepChip }) {
  if (chip.kind === "word") return <span className="text-muted-foreground">{chip.text}</span>;
  if (chip.kind === "quote") {
    return <span className="rounded border border-blue-500/30 bg-blue-500/10 px-1.5 text-foreground box-decoration-clone">“{chip.text}”</span>;
  }
  if (chip.kind === "element") {
    return (
      <span className="rounded border bg-muted px-1.5 box-decoration-clone">
        <SquareDashed aria-hidden className="mr-1 inline size-3 align-[-2px] text-muted-foreground" />
        <span className="font-mono text-[11px] leading-none">{chip.text}</span>
        {chip.nth && <span className="text-muted-foreground"> {chip.nth}</span>}
      </span>
    );
  }
  return <span className="rounded border bg-muted px-1.5 box-decoration-clone">{chip.text}</span>;
}

/** True once the element has come into view, and from then on. */
function useSeen(ref: RefObject<Element | null>): boolean {
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (seen || !el) return;
    if (typeof IntersectionObserver === "undefined") return void setSeen(true);
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setSeen(true);
    });
    io.observe(el);
    return () => io.disconnect();
  }, [ref, seen]);
  return seen;
}

/** A filmstrip thumbnail: its frame read once the strip scrolls it into view; a click shows that frame. */
function FilmFrame({ workflow, runId, frame, n, active, onPick }: { workflow: string; runId: string; frame: WalkthroughFrame; n: number; active: boolean; onPick: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  const seen = useSeen(ref);
  const q = useFrame(workflow, runId, frame, seen);
  const src = srcOf(q.data);
  return (
    <button
      ref={ref}
      type="button"
      title={frame.caption}
      aria-label={`Frame ${n + 1}${frame.caption ? `: ${frame.caption}` : ""}`}
      aria-current={active || undefined}
      onClick={onPick}
      className={cn(
        "aspect-video w-24 shrink-0 overflow-hidden rounded border-2 bg-muted/40 opacity-70 hover:opacity-100",
        active ? "border-foreground/60 opacity-100" : "border-transparent",
        frame.failed && "border-destructive/60",
      )}
    >
      {src && <img src={src} alt="" className="block size-full object-cover object-top" />}
    </button>
  );
}

/** The recording small: its newest frame with a play mark; a click hands it to `onOpen`. */
function Thumb({ workflow, runId, w, pending, onOpen, className }: { workflow: string; runId: string; w: Walkthrough | null; pending: boolean; onOpen?: () => void; className?: string }) {
  const frame = w?.frames.at(-1);
  const q = useFrame(workflow, runId, frame);
  const src = srcOf(q.data);
  const body = (
    <>
      {src ? <img src={src} alt={frame?.caption ?? ""} className="size-full object-cover object-top" /> : (pending || q.isLoading) && <Skeleton className="absolute inset-0 rounded-none" />}
      <PlayMark />
    </>
  );
  const cls = cn("relative block aspect-video w-40 overflow-hidden rounded-md border bg-muted/40", onOpen && "cursor-pointer", className);
  return onOpen ? (
    <button type="button" data-testid="walkthrough-thumb" aria-label={`Play ${w?.title ?? "the walkthrough"}`} onClick={onOpen} className={cls}>
      {body}
    </button>
  ) : (
    <div data-testid="walkthrough-thumb" className={cls}>
      {body}
    </div>
  );
}

/** The play mark on a recording's thumbnail. */
function PlayMark() {
  return (
    <span className="pointer-events-none absolute inset-0 flex items-center justify-center">
      <span className="flex size-7 items-center justify-center rounded-full bg-black/60 text-white">
        <Play aria-hidden className="size-3.5" />
      </span>
    </span>
  );
}

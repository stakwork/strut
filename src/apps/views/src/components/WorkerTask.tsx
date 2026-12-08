import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { AlertTriangle, ArrowLeft, ArrowUpRight, BookOpen, Briefcase, Camera, Check, CheckSquare, ChevronDown, ChevronRight, ClipboardList, Clock, Compass, Eye, FileText, Folder, Globe, Headphones, Image, ImagePlus, Info, Languages, Layers, ListChecks, Loader2, Lock, LogIn, MapPin, MessageSquare, Mic, Pencil, Plus, RotateCcw, ScanText, Search, Send, Sparkles, Tag, Video, X, Zap } from "lucide-react";
import {
  appLink, fieldsOf, fiatOfMsat, fiatText, formats, satsWithFiat, formProblem, localText, taskErrorCode, useAccountWidget, useApp, useAppState, useCamera, useFormats, useHost, useLocale, useStep, useTask, useTaskFileUrl, useTaskHistory, useToolInput, useVisitor, useWithdraw, useWorker, withdrawState,
  type FormSchema, type Formats, type LocalText, type PracticeFeedback, type TaskReply, type TaskReplyFile, type UseTask, type WorkerHistoryItem, type WorkerInfo, type WorkerTask as Task, type WorkerTaskGroup, type WorkerType, type WithdrawState,
} from "@strut/kit";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { ACCENT_BUTTON, ACCENT_EDGE, ACCENT_FILL, ACCENT_LINE, ACCENT_TINT, TaskForm } from "./TaskForm";
import { errorText } from "../lib/format";
import { groupEarnings, groupSummary, splitGroups } from "../lib/work-groups";
import { sentBackReason } from "../lib/work-history";
import { refusalText, useWorkerWords, type WorkerWords } from "../lib/words";
import { workerHeading } from "../lib/heading";
import { plainFields, shownFields } from "../lib/shown-fields";
import { formatExpectedSummary, homeLists, onboardingSegments, pickStarterType, practiceBannerText, qualifyingBannerText, typeStepBadge } from "../lib/worker-onboarding";
import { taskCardDescription, taskCardIconName, type TaskCardIconName } from "../lib/task-card";

export { INTERNAL_KEYS, isInternalKey, shownFields } from "../lib/shown-fields";

// The pieces of a WORKER app (plans/human-steps.md §5): what a task asks,
// the photos an answer carries, the answer's form, and a whole page that
// takes tasks one after another. `WorkerPage` is the app in one line; an app
// with a view of its own composes `WorkerTask`, `TaskPhotos` and `TaskForm`.
// The look is a phone's: a type that takes photos is camera first, any other
// form first, and every state between tasks (signed out, waiting, sent with
// what it earned, refused) a whole screen of its own. Signed in, the worker
// lands on their dashboard (`WorkHome`): the work they can do, each kind with
// what it pays and what waits, what they earned, and what they did. Every
// word is ../lib/words.ts's, in the page's language (plans/i18n.md).

/** msat as a worker reads it: `1,234 sats` (the rest of a sat dropped), as
 *  `locale` groups it (English without one). */
export function satsText(msat: number, locale?: string): string {
  return formats(locale).sats(msat);
}

/** What a task asks, in words: its `show.ask`, else `show.title`, else a
 *  `show` that is itself a string — each a string, or a language map
 *  `{ en, es }`, read in `locale`'s language (English without one). */
export function taskAsk(show: unknown, locale?: string | null): string | undefined {
  if (typeof show === "string") return localText(show, locale);
  if (!show || typeof show !== "object" || Array.isArray(show)) return undefined;
  const o = show as Record<string, unknown>;
  for (const k of ["ask", "title"]) {
    const v = o[k];
    const t = typeof v === "string" || (v && typeof v === "object" && !Array.isArray(v)) ? localText(v as LocalText, locale) : undefined;
    if (t) return t;
  }
  return undefined;
}

/** A `show` key as a label: `posted_by` → "Posted by". */
const labelOf = (key: string) => {
  const words = key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

const IMAGE_PATH = /\.(png|jpe?g|gif|webp|avif)$/i;
/** How long a task waits for its photo before it is shown without it. */
const PHOTO_WAIT_MS = 1_500;
/** The longest side of a photo chosen from the device: as the host's camera
 *  takes one (`CAMERA_DEFAULT_SIDE`), so a phone's photo fits the 5 MB cap. */
const CHOSEN_SIDE = 1600;

/** A photo chosen from the device, made a JPEG of at most `CHOSEN_SIDE` on
 *  its longest side; the file as it is when it cannot be drawn. */
async function shrink(file: File): Promise<File> {
  if (!file.type.startsWith("image/") || typeof createImageBitmap !== "function") return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, CHOSEN_SIDE / Math.max(bitmap.width, bitmap.height));
    if (scale === 1 && file.size < 1_500_000) return file;
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.88));
    return blob ? new File([blob], file.name.replace(/\.[^.]*$/, "") + ".jpg", { type: "image/jpeg" }) : file;
  } catch {
    return file;
  }
}

/** msat as sats with their fiat beside them (`50 sats (≈ $0.03)`) at the
 *  server's rate (`task/me`'s `rate`), in `currency` (USD by default); the
 *  sats alone when no rate can be read. */
export function useSatsWithFiat(currency?: string): (msat: number) => string {
  const fmt = useFormats();
  const rate = useWorker().data?.rate;
  return (msat) => satsWithFiat(msat, rate, fmt, currency);
}

/** What a task pays, in the accent's fill: `⚡ 50 sats / page (≈ $0.03)`
 *  (or `/ answer` when no unit is set), or `+50 sats` once earned. A pill on
 *  a row; `big`, the card a task and what it earned lead with. The fiat is
 *  the server's rate (`task/me`'s `rate`) in `currency` (USD by default),
 *  left off when no rate can be read. */
export function PayPill({ msat, unit, earned = false, big = false, currency, className }: { msat: number; unit?: LocalText; earned?: boolean; big?: boolean; currency?: string; className?: string }) {
  const w = useWorkerWords();
  const fmt = useFormats();
  const rate = useWorker().data?.rate;
  const label = earned
    ? `+${satsWithFiat(msat, rate, fmt, currency)}`
    : satsWithFiat(msat, rate, fmt, currency, localText(unit, fmt.locale)?.trim() || w.defaultPayUnit);
  return (
    <span
      className={cn(
        "items-center font-semibold tabular-nums",
        big ? "flex w-full gap-2 rounded-2xl px-4 py-3.5 text-xl leading-tight font-bold tracking-tight [&_svg]:size-5" : "inline-flex w-fit gap-1 rounded-full px-2.5 py-1 text-[13px] whitespace-nowrap [&_svg]:size-3.5",
        ACCENT_FILL,
        className,
      )}
      data-testid="pay"
    >
      <Zap className="shrink-0 fill-current" /> {label}
    </span>
  );
}

/** A subtle info icon that explains what a task pays per unit when tapped or clicked. */
export function PayInfo({ msat, unit, currency, className }: { msat: number; unit?: LocalText; currency?: string; className?: string }) {
  const w = useWorkerWords();
  const fmt = useFormats();
  const rate = useWorker().data?.rate;
  const text = w.payPerUnit(satsWithFiat(msat, rate, fmt, currency), localText(unit, fmt.locale)?.trim() || w.defaultPayUnit);
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={w.payInfoLabel}
          title={text}
          data-testid="pay-info"
          className={cn(
            "inline-flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            className,
          )}
        >
          <Info className="size-4" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-auto max-w-64 px-3 py-2 text-[13px]" data-testid="pay-info-content">
        {text}
      </PopoverContent>
    </Popover>
  );
}

export interface TaskPhotosProps {
  /** The task in hand: its `attachments` rule says how many and of what. */
  task: Pick<Task, "lease" | "attachments">;
  photos: File[];
  onChange: (photos: File[]) => void;
  /** The line the camera shows over the viewfinder. */
  title?: string;
  className?: string;
}

/**
 * The photos an answer carries (plans/human-steps.md §5.6), for a task type
 * whose `attachments` rule takes files, drawn camera first: a dark stage
 * with a frame to fill and Take a photo in the host's camera (the app lists
 * `camera` in `permissions:`) or Choose one from the device. Once there is
 * one, the stage shows it, with Retake; a rule that takes more lines them up
 * underneath, each with ✕, and a tile to add another, up to the rule's `max`.
 * The page sends them with the answer, `useTask().submit(answer, photos)`.
 */
export function TaskPhotos({ task, photos, onChange, title, className }: TaskPhotosProps) {
  const w = useWorkerWords();
  const camera = useCamera();
  const picker = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [shown, setShown] = useState(0);
  const rule = task.attachments;
  const urls = useObjectUrls(photos);
  // The stage shows the photo just added.
  useEffect(() => setShown(Math.max(0, photos.length - 1)), [photos.length]);
  if (!rule) return null;
  const room = rule.max - photos.length;
  const images = rule.types.every((t) => t.startsWith("image/"));
  const add = (more: File[], at = photos.length) => onChange([...photos.slice(0, at), ...more, ...photos.slice(at)].slice(0, rule.max));
  /** Take a photo; `replace` is the one it takes the place of (Retake). */
  const take = async (replace?: number) => {
    setError(null);
    try {
      const photo = await camera.capture(title ? { title } : {});
      if (!photo) return;
      if (replace === undefined) add([photo]);
      else onChange(photos.map((p, i) => (i === replace ? photo : p)));
    } catch (err) {
      setError(errorText(err));
    }
  };
  const chosen = async (files: FileList | null) => {
    setError(null);
    if (files?.length) add(await Promise.all([...files].slice(0, Math.max(room, 1)).map(shrink)));
    if (picker.current) picker.current.value = "";
  };
  const choose = () => picker.current?.click();
  const current = photos[shown];
  const drop = (i: number) => onChange(photos.filter((_, j) => j !== i));

  return (
    <div className={cn("flex flex-col gap-3", className)} data-testid="task-photos">
      <div className="relative aspect-[4/5] w-full overflow-hidden rounded-3xl bg-card text-card-foreground ring-1 ring-border">
        {current ? (
          <>
            {current.type.startsWith("image/") && urls[shown] ? (
              <img src={urls[shown]} alt={w.photo(shown + 1)} className="absolute inset-0 size-full object-cover" />
            ) : (
              <div className="absolute inset-0 grid place-items-center p-6 text-center text-sm text-muted-foreground">{current.name}</div>
            )}
            <div className="absolute inset-x-0 bottom-0 flex items-center justify-between gap-2 bg-gradient-to-t from-black/75 to-transparent px-3 pt-10 pb-3">
              <span className={cn("inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-semibold", ACCENT_FILL)}>
                <Check className="size-3.5" /> {w.added(images, shown + 1, photos.length)}
              </span>
              <div className="flex gap-2">
                <button type="button" className="inline-flex h-9 items-center gap-1.5 rounded-full bg-white/15 px-3.5 text-sm font-medium text-white backdrop-blur hover:bg-white/25" onClick={() => (camera.available ? void take(shown) : (drop(shown), choose()))}>
                  <RotateCcw className="size-4" /> {w.retake}
                </button>
                <button type="button" aria-label={w.remove(images, shown + 1)} className="grid size-9 place-items-center rounded-full bg-white/15 text-white backdrop-blur hover:bg-white/25" onClick={() => drop(shown)}>
                  <X className="size-4" />
                </button>
              </div>
            </div>
          </>
        ) : (
          <>
            <div className="absolute inset-0 bg-[radial-gradient(circle_at_50%_38%,color-mix(in_oklab,var(--color-background-inverse,oklch(82.8%_0.189_84.429))_18%,transparent),transparent_62%)]" />
            <Corners />
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 px-8 text-center">
              <div className={cn("grid size-20 place-items-center rounded-3xl border", ACCENT_EDGE, ACCENT_TINT)}>
                {images ? <Camera className="size-9" /> : <ImagePlus className="size-9" />}
              </div>
              <p className="text-[15px] leading-snug text-muted-foreground">{images ? w.fillFrame : w.addFile}</p>
              <Button type="button" className={cn("h-12 rounded-xl px-6 text-base font-semibold", ACCENT_BUTTON)} onClick={() => (camera.available && images ? void take() : choose())}>
                {camera.available && images ? <Camera /> : <ImagePlus />}
                {camera.available && images ? w.takePhoto : w.choose(images)}
              </Button>
              {camera.available && images && (
                <button type="button" className="text-sm text-muted-foreground underline-offset-4 hover:underline" onClick={choose}>
                  {w.orChoose}
                </button>
              )}
            </div>
          </>
        )}
      </div>
      {(rule.max > 1 || photos.length > 1) && (photos.length > 0 || room > 0) && (
        <div className="flex flex-wrap items-center gap-2">
          {photos.map((p, i) => (
            <button
              key={i}
              type="button"
              aria-label={w.show(images, i + 1)}
              className={cn("relative size-16 overflow-hidden rounded-xl border-2 bg-muted", i === shown ? ACCENT_LINE : "border-transparent")}
              onClick={() => setShown(i)}
            >
              {p.type.startsWith("image/") && urls[i] ? <img src={urls[i]} alt="" className="size-full object-cover" /> : <span className="p-1 text-[10px]">{p.name}</span>}
            </button>
          ))}
          {room > 0 && photos.length > 0 && (
            <button
              type="button"
              aria-label={w.add(images)}
              className="grid size-16 place-items-center rounded-xl border-2 border-dashed border-muted-foreground/30 text-muted-foreground hover:bg-muted"
              onClick={() => (camera.available && images ? void take() : choose())}
            >
              <Plus className="size-5" />
            </button>
          )}
        </div>
      )}
      <p className="text-[13px] text-muted-foreground">
        {w.rule(rule, images, photos.length)}
      </p>
      {error && <p className="rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p>}
      <input ref={picker} type="file" accept={rule.types.join(",")} multiple={room > 1} hidden onChange={(e) => void chosen(e.target.files)} />
    </div>
  );
}

/** A viewfinder's four corners, in the accent. */
function Corners() {
  const corner = cn("absolute size-9", ACCENT_LINE);
  return (
    <div aria-hidden className="pointer-events-none absolute inset-[7%]">
      <span className={cn(corner, "top-0 left-0 rounded-tl-xl border-t-[3px] border-l-[3px]")} />
      <span className={cn(corner, "top-0 right-0 rounded-tr-xl border-t-[3px] border-r-[3px]")} />
      <span className={cn(corner, "bottom-0 left-0 rounded-bl-xl border-b-[3px] border-l-[3px]")} />
      <span className={cn(corner, "right-0 bottom-0 rounded-br-xl border-r-[3px] border-b-[3px]")} />
    </div>
  );
}

/** A `blob:` URL for each file, revoked when it goes. */
function useObjectUrls(files: File[]): string[] {
  const [urls, setUrls] = useState<string[]>([]);
  useEffect(() => {
    const made = files.map((f) => URL.createObjectURL(f));
    setUrls(made);
    return () => made.forEach((u) => URL.revokeObjectURL(u));
  }, [files]);
  return urls;
}

/** One of a task's own files, drawn when it is an image; `onDone` once it
 *  has loaded or could not be. */
function TaskFileImage({ task, path, onDone }: { task: Pick<Task, "lease">; path: string; onDone?: () => void }) {
  const file = useTaskFileUrl(task, path);
  const failed = !!file.error;
  useEffect(() => {
    if (failed) onDone?.();
  }, [failed]); // eslint-disable-line react-hooks/exhaustive-deps -- once per failure
  if (failed) return null;
  return (
    <div className="overflow-hidden rounded-2xl border bg-muted/50">
      {file.url ? <img src={file.url} alt={path} onLoad={onDone} onError={onDone} className="max-h-[55vh] w-full object-contain" /> : <div className="aspect-[4/3] w-full animate-pulse bg-muted" />}
    </div>
  );
}

export interface WorkerTaskProps {
  /** The task in hand (`useTask().task`). */
  task: Task;
  /** `useTask().submit`: the answer, with the photos when the type takes them. */
  submit: UseTask["submit"];
  /** `useTask().skip`; no Skip button without it. */
  skip?: UseTask["skip"];
  /** The send button's text. */
  label?: string;
  /** Called when the task is ready to look at: its first photo loaded (or
   *  failed), at once when it shows none. */
  onReady?: () => void;
  /** Optional status banner above the task heading (e.g. qualifying or practice progress). */
  banner?: ReactNode;
  /** Hide the pay pill: a first-time worker's starter run. */
  hidePay?: boolean;
  className?: string;
}

/**
 * Any task, drawn with no view of its own, for a phone: what it pays and
 * what it asks (`show.ask`, the rest of `show`'s plain fields, the task's
 * image files), then — for a type that takes photos — the camera's stage
 * (`TaskPhotos`), then the answer's fields (`TaskForm`), and Skip and Send in
 * a bar held at the bottom. Send stays off until the photos the rule needs
 * are there. Fit for a type whose answer is plain fields and a photo; a type
 * that needs more (a box on a photo) is drawn by the app's own view.
 */
export function WorkerTask({ task, submit, skip, label, banner, hidePay = false, onReady, className }: WorkerTaskProps) {
  const w = useWorkerWords();
  const [photos, setPhotos] = useState<File[]>([]);
  // A new task starts with no photos.
  useEffect(() => setPhotos([]), [task.lease]);
  const locale = useLocale();
  const ask = taskAsk(task.show, locale);
  const fields = shownFields(task.show);
  const rule = task.attachments;
  const images = task.files.filter((p) => IMAGE_PATH.test(p));
  useEffect(() => {
    if (images.length === 0) onReady?.();
  }, [task.lease]); // eslint-disable-line react-hooks/exhaustive-deps -- once per task
  const short = rule && photos.length < rule.min ? rule.min - photos.length : 0;
  const waitingFor = short ? w.addToSend(short, rule!.min) : undefined;
  const send = async (answer: Record<string, unknown>) => {
    if (short) throw new Error(waitingFor);
    await submit(answer, photos);
  };
  return (
    <div className={cn("flex flex-1 flex-col gap-5", className)} data-testid="worker-task">
      <div className="flex flex-col gap-2.5">
        {banner}
        <div className="flex items-start justify-between gap-2">
          <h2 className="text-[26px] leading-[1.15] font-semibold tracking-[-0.02em] text-balance">{ask ?? w.aTask}</h2>
          {!hidePay && task.payMsat > 0 && <PayInfo msat={task.payMsat} unit={task.payUnit} className="mt-0.5" />}
        </div>
        {fields.length > 0 && (
          <dl className="mt-1 w-full max-w-full min-w-0 grid grid-cols-1 gap-y-2.5 sm:grid-cols-[minmax(auto,max-content)_minmax(0,1fr)] sm:gap-x-4 sm:gap-y-2 rounded-2xl border bg-card px-4 py-3 text-sm">
            {fields.map(([k, v]) => (
              <div key={k} className="min-w-0 sm:contents">
                <dt className="text-[13px] text-muted-foreground sm:max-w-[12rem] sm:truncate sm:text-sm sm:whitespace-nowrap" title={labelOf(k)}>{labelOf(k)}</dt>
                <dd className="m-0 min-w-0 font-medium [overflow-wrap:anywhere] break-words whitespace-pre-line">{v}</dd>
              </div>
            ))}
          </dl>
        )}
      </div>
      {images.map((p, i) => (
        <TaskFileImage key={p} task={task} path={p} {...(i === 0 && onReady ? { onDone: onReady } : {})} />
      ))}
      {rule && <TaskPhotos task={task} photos={photos} onChange={setPhotos} {...(ask ? { title: ask } : {})} />}
      <TaskForm task={task} onSubmit={send} {...(skip ? { onSkip: () => skip() } : {})} label={label ?? w.send} bar {...(waitingFor ? { waitingFor } : {})} />
    </div>
  );
}

export interface WorkerPageProps {
  /** One task type alone on the dashboard; left out, every type this app draws. */
  type?: string;
  /** The app's name, in the header: without one, the server's name (the
   *  employer, `useHost().name`) when it has one, else "Tasks" in the page's
   *  language. */
  title?: string;
  /** The header's second line ("Tasks" under the server's name; else none;
   *  "" for none). */
  subtitle?: string;
  /** The header's mark (a lucide icon); a briefcase without one. */
  icon?: ReactNode;
  /** What the work is, shown before sign-in (never once signed in: it asks
   *  them to sign in); a line saying so in the page's language without one. */
  intro?: ReactNode;
  /** The dashboard lists the task types of EVERY app the worker can open
   *  here (`task/me { all }`), not this app's alone: a type another app
   *  draws opens that app on it when tapped (`appLink(app, { type })`),
   *  whose Back returns here. strut/tasks's, the server's one work link. */
  everyApp?: boolean;
  /** Show the top-level header (icon and title) when not inside a task.
   *  Default true. When false, the header only appears when navigating back
   *  from a task or showing onboarding progress. */
  header?: boolean;
  className?: string;
}

/** What was sent, for the screen after: what it earned and the answer as given. */
interface Sent {
  /** The lease it was answered by: what the workflow's reply comes back on. */
  lease?: string;
  /** The task type that was answered. */
  type?: string;
  msat: number;
  /** It earns `msat` only once it is marked OK. */
  onOk?: boolean;
  answer: Record<string, unknown>;
  schema: unknown;
  photos: File[];
  /** Practice feedback returned by `task/submit` when this was a practice task. */
  practice?: PracticeFeedback;
  /** True when this submission was a practice test. */
  isPractice?: boolean;
  /** The task type's intro (used as rubric context for photo practice tasks). */
  typeIntro?: LocalText;
  /** True when the task took photo/file attachments. */
  hasAttachments?: boolean;
  /** A qualifying test: which of how many. Its grade and pay wait for the
   *  last one, so the sent screen shows neither. */
  test?: { n: number; of: number };
}

/** A first-time worker's starter run: the welcome, then the normal task flow
 *  on the starter type under a progress bar, until they take the starter
 *  tasks or go to the dashboard. Held in state, not read from `task/me`, so
 *  the first answer (which makes `completedTasks` 1) does not end it. */
interface OnboardingState {
  type: string;
  practice: boolean;
  total: number;
  done: number;
  /** Past the welcome. */
  started: boolean;
}

/**
 * A worker app's whole page, phone first: a header with the app's mark, then
 * one screen at a time — sign in; the DASHBOARD (`WorkHome`: the work they
 * can do, what they earned, what they did), where choosing a kind of work
 * starts it; the task in hand, drawn by `WorkerTask` with its photos and sent
 * with them; what the last answer earned (held until it clears), with the
 * answer as given and Next task; and while there is no task, that it is
 * looking, or why the viewer may take none here. Back returns to the
 * dashboard; a task left in hand waits there as Continue. The app grants
 * `task/next`, `task/submit`, `task/skip` and `task/me` (`task/file` to show
 * a task's files; `task/history` for what they did; `task/withdraw` for the
 * account widget's Withdraw) and lists `camera` in `permissions:` for Take a
 * photo. A visitor (the public view) signs in on the page; a member or an
 * admin — the page shown in their assistant's chat — is signed in already,
 * and works and earns as themselves.
 */
export function WorkerPage({ type, title: named, subtitle: line, icon, intro, everyApp = false, header = true, className }: WorkerPageProps) {
  const locale = useLocale();
  const w = useWorkerWords();
  const visitor = useVisitor();
  const account = useAccountWidget();
  const here = useApp()?.name;
  const host = useHost();
  // Whose work this is: the server's name (the employer) heads a page that
  // names itself nothing, "Tasks" under it.
  const { title, subtitle } = workerHeading({ named, line, server: host.name, words: w });
  // A member's or an admin's page — the app in their assistant's chat, or
  // strut's own UI — is not the public view: strut knows who is looking
  // already, and `task/me` says who. Only a visitor signs in on the page.
  const known = !host.public;
  const me = useWorker({ enabled: !!visitor.actor || known, all: everyApp });
  const signedIn = !!visitor.actor || (known && !!me.data?.actor);
  // Per-viewer record of which task types' first-open intro screen has been seen.
  const [seenIntros, setSeenIntros] = useAppState<Record<string, boolean>>("workerSeenIntros", {});
  // A visitor in Peel may be signed in already as far as Peel goes: the page
  // it opened from the worker's own invite holds Peel's sign-in grant. So the
  // page asks as it loads, silently — Peel answers a grant with a toast and
  // nothing else; anything less draws nothing here and leaves Sign in to
  // start. One ask a page.
  const [signingIn, setSigningIn] = useState(false);
  const askedSilently = useRef(false);
  useEffect(() => {
    if (askedSilently.current || known || !visitor.available || visitor.actor) return;
    askedSilently.current = true;
    setSigningIn(true);
    void visitor
      .signIn({ silent: true })
      .catch(() => undefined)
      .finally(() => setSigningIn(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the page can sign in at all
  }, [known, visitor.available, visitor.actor]);
  /** What they are working on: a type, every type (`null`), or nothing yet — the dashboard. */
  const [working, setWorking] = useState<string | null | undefined>(undefined);
  /** Explicitly requesting practice tests via `task/next({ practice: true })`. */
  const [practiceMode, setPracticeMode] = useState(false);
  /** First-open intro screen for a type before leasing its first task. */
  const [introType, setIntroType] = useState<string | null>(null);
  /** A first-time worker's starter run (level 0, no task done yet). */
  const [onboarding, setOnboarding] = useState<OnboardingState | null>(null);
  const onboardingInit = useRef(false);
  // Opened on one kind of work (`appLink(app, { type })`, as another app's
  // dashboard opens it, or an invite's link): straight to it, once, when this
  // app draws it; a kind another app draws goes first on the dashboard, one
  // tap away (below).
  const input = useToolInput<Record<string, unknown>>();
  const opened = typeof input?.["type"] === "string" ? input["type"] : undefined;
  const openedOnce = useRef(false);
  /** Opened on a kind and not yet past it: the page waits (One moment)
   *  rather than drawing the dashboard for the instant before it starts
   *  that kind here. */
  const [handingOff, setHandingOff] = useState(!!opened);
  /** From the moment an answer goes until Next task: no next task is
   *  leased meanwhile, so a worker who stops here holds nothing. */
  const [paused, setPaused] = useState(false);
  const work = useTask(working ?? type, {
    enabled: signedIn && working !== undefined && !paused && !introType,
    practice: practiceMode,
  });
  /** The task in hand shown once its photo is there (`WorkerTask`'s
   *  `onReady`), or after `PHOTO_WAIT_MS`: until then it loads hidden,
   *  behind the spinner, so it appears whole rather than photo last. */
  const [readyLease, setReadyLease] = useState<string>();
  const lease = work.task?.lease;
  const ready = !!lease && readyLease === lease;
  useEffect(() => {
    if (!lease || ready) return;
    const timer = setTimeout(() => setReadyLease(lease), PHOTO_WAIT_MS);
    return () => clearTimeout(timer);
  }, [lease, ready]);
  /** The app that draws a kind, when it is not this one. */
  const drawnElsewhere = (kind: string) => {
    const app = me.data?.types.find((t) => t.name === kind)?.app;
    return app && here && app !== here ? app : undefined;
  };
  /** Mark a type's intro as seen for this viewer. */
  const markIntroSeen = (kind: string) => {
    setSeenIntros((prev) => (prev[kind] ? prev : { ...prev, [kind]: true }));
  };
  /** Work on a kind: here when this app draws it, else in the app that does. */
  const start = (kind: string | null, opts?: { practice?: boolean }) => {
    const app = kind === null ? undefined : drawnElsewhere(kind);
    if (app) {
      void host.openLink(appLink(app, { type: kind }));
      return;
    }
    const found = kind ? me.data?.types.find((t) => t.name === kind) : undefined;
    if (found?.locked) return;
    setPracticeMode(!!opts?.practice);
    if (found?.intro && !seenIntros[found.name] && !me.data?.holding) {
      setIntroType(found.name);
      setWorking(found.name);
    } else {
      setIntroType(null);
      setWorking(kind);
    }
  };
  // A first-time worker (level 0, no task done) starts with the starter run
  // however they came. A kind the page was opened on (an invite's) waits:
  // first on the dashboard when the run ends, or the starter itself when it
  // has practice of its own. Decided before the first paint with `task/me`'s
  // answer, so the dashboard never shows for a frame before the welcome.
  useLayoutEffect(() => {
    if (!signedIn || !me.data || onboardingInit.current) return;
    onboardingInit.current = true;
    if (me.data.holding) return;
    const starter = pickStarterType(me.data, { only: type, here, prefer: opened });
    if (!starter) return;
    setOnboarding({ type: starter.type.name, practice: starter.practice, total: starter.total, done: 0, started: false });
    openedOnce.current = true;
    setHandingOff(false);
  }, [signedIn, me.data, opened, type, here]);
  // Collapse the host's account widget while onboarding, so no balance,
  // `0 sats` or Withdraw distracts a first-time worker.
  const inOnboarding = signedIn && onboarding !== null;
  useEffect(() => {
    if (!account.available) return;
    void account.setPlacement({ collapsed: inOnboarding }).catch(() => undefined);
  }, [account.available, inOnboarding]);
  // Once `task/me` has answered — an invite's grant made by then — and only
  // when the worker may do it: else the dashboard, which says what they can.
  // A kind another app draws is NOT opened from here: it goes first on the
  // dashboard, and the worker's tap opens that app. A page that opens another
  // by itself, untapped, is one a phone's Back skips: Android's web view then
  // says there is nothing to go back to, so Peel drew no Back, and Peel opens
  // the invite's link at every start, so it jumped there every time
  // (2026-11-20).
  useEffect(() => {
    if (!signedIn || !opened || openedOnce.current || !me.data) return;
    openedOnce.current = true;
    if (me.data.types.some((t) => t.name === opened) && !drawnElsewhere(opened)) setWorking(opened);
    setHandingOff(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `drawnElsewhere` reads me.data, which is a dependency
  }, [signedIn, opened, me.data]);
  const [sent, setSent] = useState<Sent | null>(null);
  const submit: UseTask["submit"] = async (answer, files) => {
    const held = work.task;
    setPaused(true);
    let result: { ok: true; practice?: PracticeFeedback };
    try {
      result = await work.submit(answer, files);
    } catch (err) {
      setPaused(false);
      throw err;
    }
    const answeredType = held?.type ?? (typeof working === "string" ? working : undefined);
    const typeInfo = answeredType ? me.data?.types.find((t) => t.name === answeredType) : undefined;
    // What the server says, not the mode asked for: a check served in practice
    // mode is still a check, and must not read as a missed practice.
    const isPractice = Boolean(held?.practice || result.practice);
    // While qualifying, every task served is a test: count this one in.
    const q = !isPractice && typeInfo?.phase === "qualifying" ? typeInfo.qualify : undefined;
    setSent({
      ...(held ? { lease: held.lease } : {}),
      ...(answeredType ? { type: answeredType } : {}),
      msat: held?.payMsat ?? 0,
      ...(held?.payOn === "ok" ? { onOk: true } : {}),
      answer: (answer ?? {}) as Record<string, unknown>,
      schema: held?.answer,
      photos: [...(files ?? [])],
      ...(result.practice ? { practice: result.practice } : {}),
      ...(isPractice ? { isPractice: true } : {}),
      ...(typeInfo?.intro ? { typeIntro: typeInfo.intro } : {}),
      ...(held?.attachments ? { hasAttachments: true } : {}),
      ...(q && q.need > 0 ? { test: { n: Math.min(q.done + 1, q.need), of: q.need } } : {}),
    });
    setOnboarding((prev) => (prev ? { ...prev, done: prev.done + 1 } : null));
    return result;
  };
  const next = () => {
    setSent(null);
    setPaused(false);
  };
  const nextPractice = () => {
    setPracticeMode(true);
    setSent(null);
    setPaused(false);
  };
  const takeTest = () => {
    setOnboarding(null);
    setPracticeMode(false);
    setSent(null);
    setPaused(false);
  };
  const home = () => {
    setOnboarding(null);
    setIntroType(null);
    setPracticeMode(false);
    setSent(null);
    setPaused(false);
    setWorking(undefined);
  };
  /** Whether there is more of what they are working on: a standing type, or one with tasks waiting. */
  const more = (me.data?.types ?? []).some(
    (t) => (working == null || t.name === working) && (type === undefined || t.name === type) && (!here || t.app === here) && (t.standing || (t.waiting ?? 0) > 0 || t.phase === "qualifying" || t.phase === "practicing"),
  );
  const mark = icon ?? <Briefcase className="size-4" />;
  const activeTypeName = work.task?.type ?? (typeof working === "string" ? working : sent?.type);
  const activeType = activeTypeName ? me.data?.types.find((t) => t.name === activeTypeName) : undefined;

  let body: ReactNode;
  if (!signedIn && ((known && me.isLoading) || signingIn)) {
    body = <Screen icon={<Loader2 className="size-10 animate-spin" />} heading={w.oneMoment} />;
  } else if (!signedIn) {
    body = (
      <Screen
        icon={mark}
        heading={w.signInHeading}
        text={intro ?? w.signInText}
        bar={
          visitor.available ? (
            <Button className={cn("h-12 w-full rounded-xl text-base font-semibold", ACCENT_BUTTON)} onClick={() => void visitor.signIn()}>
              <LogIn /> {w.signIn}
            </Button>
          ) : (
            <p className="text-center text-sm text-muted-foreground">{w.signInClosed}</p>
          )
        }
      />
    );
  } else if (onboarding && !onboarding.started) {
    const starter = onboarding;
    body = (
      <OnboardingWelcome
        kicker={`${title.toUpperCase()} / 01`}
        subline={w.onboardingSubline}
        onStart={() => {
          markIntroSeen(starter.type);
          setPracticeMode(starter.practice);
          setWorking(starter.type);
          setOnboarding({ ...starter, started: true });
        }}
      />
    );
  } else if (handingOff && working === undefined && !me.isError) {
    body = <Screen icon={<Loader2 className="size-10 animate-spin" />} heading={w.oneMoment} />;
  } else if (working === undefined) {
    body = <WorkHome only={type} all={everyApp} onStart={start} seenIntros={seenIntros} {...(opened ? { first: opened } : {})} />;
  } else if (introType) {
    const introTarget = me.data?.types.find((t) => t.name === introType);
    const introText = localText(introTarget?.intro, locale);
    const isPracticing = introTarget?.phase === "practicing";
    const canPracticeOptional = !isPracticing && (introTarget?.practice?.available ?? 0) > 0;
    body = (
      <TypeIntroScreen
        title={typeLabel(introType, introTarget?.title, locale)}
        text={introText ?? ""}
        primaryLabel={isPracticing ? w.introStartPractice : w.introStartWork}
        onStart={() => {
          markIntroSeen(introType);
          setIntroType(null);
        }}
        {...(canPracticeOptional
          ? {
              secondaryLabel: w.introPracticeFirst,
              onSecondary: () => {
                markIntroSeen(introType);
                setPracticeMode(true);
                setIntroType(null);
              },
            }
          : {})}
      />
    );
  } else if (sent) {
    if (sent.isPractice || sent.practice) {
      const needPractice = activeType?.phase === "practicing" && (activeType.practice?.done ?? 0) < (activeType.practice?.need ?? 0);
      const canQualify = activeType?.phase === "qualifying" && !needPractice;
      const hasMorePractice = (activeType?.practice?.available ?? 0) > 0;
      // A first-timer ready for the starter tasks is not offered more practice.
      const offerMore = canQualify && hasMorePractice && !onboarding;
      body = (
        <PracticeResultScreen
          sent={sent}
          primaryLabel={canQualify ? w.takeTheTest : hasMorePractice ? w.tryAnother : w.done}
          onPrimary={canQualify ? takeTest : hasMorePractice ? nextPractice : home}
          {...(offerMore ? { secondaryLabel: w.tryAnother, onSecondary: nextPractice } : { secondaryLabel: w.backToWork, onSecondary: home })}
          {...(offerMore ? { tertiaryLabel: w.backToWork, onTertiary: home } : {})}
        />
      );
    } else {
      body = <SentScreen sent={sent} next={more} onNext={next} onHome={home} />;
    }
  } else if (work.task) {
    const bannerText = work.task.practice ? practiceBannerText(activeType, w) : qualifyingBannerText(activeType, w);
    const shown = work.task.lease;
    body = (
      <>
        {!ready && <LoadingNext bar={<BackBar onBack={home} />} />}
        <div className={cn("flex flex-1 flex-col", !ready && "hidden")}>
          <WorkerTask
            key={shown}
            task={work.task}
            submit={submit}
            skip={work.skip}
            hidePay={!!onboarding}
            onReady={() => setReadyLease(shown)}
            {...(bannerText ? { banner: <TaskPhaseBanner text={bannerText} practice={!!work.task.practice} /> } : {})}
          />
        </div>
      </>
    );
  } else if (work.status === "inactive") {
    body = (
      <Screen
        icon={<Clock className="size-10" />}
        heading={w.signedIn}
        text={
          <>
            {w.noWorkYet}
            {work.error ? ` ${refusalText(work.error, w)}` : ""}
            <span className="mt-3 block text-[13px]">{w.checksAgain}</span>
          </>
        }
        bar={<BackBar onBack={home} />}
      />
    );
  } else if (work.status === "error") {
    body = (
      <Screen
        tone="error"
        icon={<AlertTriangle className="size-10" />}
        heading={w.cantReach}
        text={
          <>
            {work.error ? refusalText(work.error, w) || errorText(work.error) : w.somethingWrong}
            <span className="mt-3 flex items-center justify-center gap-1.5 text-[13px]">
              <Loader2 className="size-3.5 animate-spin" /> {w.tryingAgain}
            </span>
          </>
        }
        bar={<BackBar onBack={home} />}
      />
    );
  } else if (!work.empty) {
    body = <LoadingNext bar={<BackBar onBack={home} />} />;
  } else {
    body = (
      <Screen
        icon={<Loader2 className="size-10 animate-spin [animation-duration:2.4s]" />}
        heading={w.looking}
        text={w.noTasksNow}
        bar={<BackBar onBack={home} />}
      />
    );
  }

  const back = signedIn && working !== undefined && !sent;
  const progress = onboarding && onboardingSegments(onboarding.total, !onboarding.started ? "welcome" : sent ? "result" : "task", onboarding.done);
  const showHeader = Boolean(progress || back || header);
  return (
    <div className={cn("mx-auto flex min-h-dvh w-full max-w-xl flex-col bg-background text-foreground", className)} data-testid="worker-page">
      {progress ? (
        // First-time worker: the app's name (when header is shown) and their progress, nothing else.
        <header className="sticky top-0 z-20 flex flex-col gap-3 bg-background/95 px-5 pt-4 pb-3 backdrop-blur">
          {header && (
            <div className={cn("truncate text-lg font-bold tracking-tight", account.available && "pr-40")}>{title}</div>
          )}
          <OnboardingProgressBar segments={progress.segments} filled={progress.filled} />
        </header>
      ) : back || header ? (
        <header className={cn("sticky top-0 z-20 flex items-center gap-2.5 bg-background/90 px-4 pt-3.5 pb-3 backdrop-blur", account.available && "pr-44")}>
          {back ? (
            <button type="button" aria-label={w.backToWork} onClick={home} className="grid size-8 shrink-0 place-items-center rounded-[10px] border bg-card text-foreground [&_svg]:size-4">
              <ArrowLeft />
            </button>
          ) : (
            <div className={cn("grid size-8 shrink-0 place-items-center rounded-[10px] [&_svg]:size-4", ACCENT_FILL)}>{mark}</div>
          )}
          <div className="min-w-0 flex-1">
            <div className="truncate text-[15px] leading-tight font-semibold">{back && working ? typeLabel(working, me.data?.types.find((t) => t.name === working)?.title, locale) : title}</div>
            {(back && working ? title : subtitle) && <div className="truncate text-xs text-muted-foreground">{back && working ? title : subtitle}</div>}
          </div>
        </header>
      ) : null}
      <main className={cn("flex flex-1 flex-col px-4", showHeader ? "pt-1" : "pt-4", onboarding && "px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]")}>{body}</main>
    </div>
  );
}

/** A type as a worker reads it: its `title` (what the admin calls it, in
 *  the workers' language), else its name's last segment, words spaced and
 *  capitalised — `shops/photo-check` → "Photo check". A title may be a
 *  language map `{ en, es }`: the `locale`'s language is read. */
export function typeLabel(name: string, title?: LocalText, locale?: string | null): string {
  return localText(title, locale) || labelOf(name.split("/").pop() || name);
}

/** How often the dashboard reads what waits again, while it is shown. */
const HOME_POLL_MS = 15_000;

/**
 * The worker's DASHBOARD (plans/human-steps.md §5): the task in their hand
 * (Continue, or Let go), the kinds of work they can do here — each with what it pays
 * and whether there is work of it now (any time, for a standing type; how
 * many wait, for tasks a workflow made) — what they earned here, and their
 * own tasks, newest first, with how each ended and what it earned. Choosing a
 * kind starts it (`onStart(type)`); Start working takes any kind this app
 * draws (`null`). With `all`, every app's kinds the worker can open here; one
 * another app draws says so, and `onStart` is for the page to open that app.
 * `first`: the kind the page was opened on, listed first.
 */
export function WorkHome({
  only,
  all = false,
  first,
  seenIntros,
  onStart,
}: {
  only?: string;
  all?: boolean;
  first?: string;
  seenIntros?: Record<string, boolean>;
  onStart: (type: string | null) => void;
}) {
  const w = useWorkerWords();
  const locale = useLocale();
  const here = useApp()?.name;
  const me = useWorker({ all });
  const history = useTaskHistory({ all, groups: true });
  const { refetch } = me;
  const { refetch: reread } = history;
  // Read both again on coming back (a task just taken is in neither), then
  // what waits every little while.
  useEffect(() => {
    void refetch();
    void reread();
    const timer = setInterval(() => void refetch(), HOME_POLL_MS);
    return () => clearInterval(timer);
  }, [refetch, reread]);

  if (!me.data) {
    return me.error ? (
      <Screen tone="error" icon={<AlertTriangle className="size-10" />} heading={w.cantReach} text={refusalText(me.error, w) || errorText(me.error)} />
    ) : (
      <Screen icon={<Loader2 className="size-10 animate-spin" />} heading={w.oneMoment} />
    );
  }
  const info: WorkerInfo = me.data;
  const types = info.types.filter((t) => only === undefined || t.name === only).sort((a, b) => Number(b.name === first) - Number(a.name === first));
  if (info.status === "suspended" || info.status === "banned") {
    return <Screen icon={<Clock className="size-10" />} heading={w.paused} text={w.pausedText} />;
  }
  const holding = info.holding && types.some((t) => t.name === info.holding!.type) ? info.holding : undefined;
  /** What a type is called here: its title, when the worker still holds it. */
  const titleOf = (name: string) => info.types.find((t) => t.name === name)?.title;
  // A task of a group is drawn by its group's row; the rest stay a flat list.
  const items = history.data?.items.filter((i) => !i.group && (only === undefined || i.type === only)) ?? [];
  const groups = (history.data?.groups ?? []).filter((g) => only === undefined || g.type === only);
  /** A kind another app draws: it opens there. */
  const elsewhere = (t: WorkerType) => !!here && t.app !== here;
  /** The app a kind's groups open in, when another app draws it. */
  const appOf = (name: string) => {
    const t = info.types.find((k) => k.name === name);
    return t && elsewhere(t) ? t.app : undefined;
  };
  const mine = types.filter((t) => !elsewhere(t) && !t.locked);
  const any = mine.some((t) => t.standing || (t.waiting ?? 0) > 0 || t.phase === "practicing" || t.phase === "qualifying");
  const { ready, later } = homeLists(types, { ...(here ? { here } : {}), ...(holding ? { holding: holding.type } : {}) });

  return (
    <div className="flex flex-1 flex-col gap-6 pb-[max(1rem,env(safe-area-inset-bottom))]" data-testid="work-home">
      <WalletCard info={info} />
      {holding && (
        <InHand
          holding={holding}
          title={titleOf(holding.type)}
          onContinue={() => onStart(holding.type)}
          onGone={() => {
            void refetch();
            void reread();
          }}
        />
      )}

      {(ready.length > 0 || later.length === 0) && (
        <section className="flex flex-col gap-2.5">
          <h2 className="text-xs font-semibold tracking-wide text-brand uppercase">{w.workYouCanDo}</h2>
          {ready.length === 0 ? (
            <p className="rounded-2xl border bg-muted/40 px-4 py-5 text-center text-sm text-muted-foreground">
              {w.noWorkText}
            </p>
          ) : (
            <ul className="flex flex-col gap-2">
              {ready.map((t) => (
                <li key={t.name}>
                  <TypeRow
                    type={t}
                    onStart={() => onStart(t.name)}
                    blocked={!!holding && holding.type !== t.name}
                    seenIntro={Boolean(seenIntros?.[t.name])}
                    {...(elsewhere(t) ? { app: t.app } : {})}
                  />
                </li>
              ))}
            </ul>
          )}
          {mine.length > 1 && !holding && any && (
            <Button className={cn("mt-1 h-12 w-full rounded-xl text-base font-semibold", ACCENT_BUTTON)} onClick={() => onStart(only ?? null)}>
              {w.startWorking} <span aria-hidden>→</span>
            </Button>
          )}
        </section>
      )}

      {later.length > 0 && (
        <section className="flex flex-col gap-2.5" data-testid="nothing-now">
          <h2 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">{w.nothingRightNow}</h2>
          <ul className="flex flex-col gap-2">
            {later.map((t) => (
              <li key={t.name} className="rounded-2xl border border-dashed px-4 py-3">
                <span className="block truncate text-base font-semibold text-muted-foreground">{typeLabel(t.name, t.title, locale)}</span>
                <span className="mt-0.5 block text-[13px] text-muted-foreground">{w.showsWhenWork}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {!history.error && (
        <section className="flex flex-col gap-2.5">
          <h2 className="text-xs font-semibold tracking-wide text-brand uppercase">{w.yourWork}</h2>
          {items.length === 0 && groups.length === 0 ? (
            <p className="text-sm text-muted-foreground">{w.nothingYet}</p>
          ) : (
            <>
              <WorkGroups groups={groups} all={all} titleOf={titleOf} appOf={appOf} />
              {items.length > 0 && (
                <ul className="flex flex-col divide-y rounded-2xl border bg-card" data-testid="work-history">
                  {items.map((i) => (
                    <HistoryRow key={i.lease} item={i} title={titleOf(i.type)} />
                  ))}
                </ul>
              )}
            </>
          )}
        </section>
      )}
    </div>
  );
}

/**
 * Their wallet, on top: what they can withdraw now, with Withdraw beside it
 * (`withdrawState`, the same decision as the host's account widget: a button
 * only when a withdrawal can go through, for the most `task/me` says one may
 * ask now; the server picks the address), what is still in review, and why
 * none can go when one can't. Under it their level (plans/worker-progress.md):
 * XP is every sat they ever earned here, so it is the same money, smaller.
 */
function WalletCard({ info }: { info: WorkerInfo }) {
  const w = useWorkerWords();
  const fmt = useFormats();
  const { walletName } = useHost();
  const rate = useWorker().data?.rate;
  const { withdraw, status } = useWithdraw();
  const [note, setNote] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const free = info.balance.withdrawableMsat;
  const fiat = fiatOfMsat(free, rate);
  const state = withdrawState(free, info.payout);
  const sending = status === "sending";
  // A sign-in with no Sphinx address (plans/browser-workers.md): the page's
  // host asks where it goes in a sheet of its own, which is the confirmation.
  const lightning = info.payout?.to === "lightning";
  const line = note ?? withdrawLine(state, w, fmt, walletName, lightning);
  const go = async (msat: number) => {
    setNote(null);
    try {
      const r = await withdraw(msat);
      setNote(r.state === "failed" ? w.withdrawFailed : lightning ? (r.state === "pending" ? w.withdrawPendingLightning : w.withdrawSentLightning) : r.state === "pending" ? w.withdrawPending(walletName) : w.withdrawSent(walletName));
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      // They closed the host's sheet: nothing happened, nothing to say.
      if (!/^cancelled:/.test(err.message)) setNote(refusalText(err, w) || errorText(err));
    } finally {
      setConfirmOpen(false);
    }
  };
  // Under a cent the fiat reads "≈ US$0.00": no figure at all says more.
  const under = fiat !== undefined && fiat >= 0.005 ? `≈ ${fiatText(fiat, undefined, fmt.locale)}` : "";
  return (
    <div className="overflow-hidden rounded-2xl border bg-card" data-testid="wallet">
      <div className="flex flex-col gap-2.5 px-4 pt-4 pb-3.5">
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <div className="text-[28px] leading-tight font-bold tracking-tight tabular-nums">{fmt.sats(free)}</div>
            {under && <div className="text-[13px] text-muted-foreground tabular-nums">{under}</div>}
          </div>
          {state.kind === "ready" && (
            <Button disabled={sending} onClick={() => (lightning ? void go(state.maxMsat) : setConfirmOpen(true))} className={cn("h-11 shrink-0 rounded-xl px-4 text-[15px] font-semibold", ACCENT_BUTTON)}>
              {sending ? <Loader2 className="size-4 animate-spin" /> : null}
              {sending ? w.withdrawing : w.withdraw}
            </Button>
          )}
        </div>
        {line && <p className="m-0 text-[13px] text-muted-foreground" role="status" data-testid="withdraw-line">{line}</p>}
      </div>
      {info.xp && <LevelStrip xp={info.xp} {...(info.pendingMsat ? { pendingMsat: info.pendingMsat } : {})} />}
      {state.kind === "ready" && (
        <Dialog open={confirmOpen} onOpenChange={(o) => { if (!sending) setConfirmOpen(o); }}>
          <DialogContent data-testid="withdraw-confirm-dialog">
            <DialogHeader>
              <DialogTitle>{w.withdrawConfirmTitle(fmt.sats(state.maxMsat))}</DialogTitle>
              <DialogDescription>{w.withdrawConfirmBody(satsWithFiat(state.maxMsat, rate, fmt), walletName)}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button type="button" variant="outline" disabled={sending} onClick={() => setConfirmOpen(false)}>
                {w.cancel}
              </Button>
              <Button type="button" disabled={sending} onClick={() => void go(state.maxMsat)} className={cn(ACCENT_BUTTON)}>
                {sending ? <Loader2 className="size-4 animate-spin" /> : null}
                {sending ? w.withdrawing : w.withdraw}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

/** What the withdraw line says for a state: a payout on its way, or why none can go now. */
function withdrawLine(state: WithdrawState, w: WorkerWords, fmt: Formats, wallet?: string, lightning = false): string | undefined {
  switch (state.kind) {
    case "none":
    case "ready": return undefined;
    case "out": return lightning ? w.withdrawOutLightning(fmt.sats(state.msat)) : w.withdrawOut(fmt.sats(state.msat), wallet);
    case "blocked":
      switch (state.why) {
        case "no_address": return w.withdrawNoAddress;
        case "off": return w.withdrawOff;
        case "cannot_pay": return w.withdrawCannotPay;
        case "not_here": return w.withdrawNotHere;
        case "day_limit": return w.withdrawDayLimit;
        // The minimum with the most a routing fee may take on top: one figure, what they need.
        case "below_min": return w.withdrawBelowMin(fmt.sats(state.minMsat + state.feeMsat));
        case "paused": return w.withdrawPaused;
      }
  }
}

/** The level bar's steps: the way to the next level in equal parts. */
const LEVEL_STEPS = 5;

/**
 * Their level along the wallet's foot: the bar, in steps, from where this level starts
 * to where the next does, what a type that pays on OK would add drawn faint
 * after it. Drawn only when `task/me` says it: a missing XP is not Level 0.
 * Still, as numbers are: nothing moves on the dashboard.
 */
function LevelStrip({ xp, pendingMsat }: { xp: NonNullable<WorkerInfo["xp"]>; pendingMsat?: number }) {
  const w = useWorkerWords();
  const level = Math.max(1, xp.level);
  const to = xp.toSats;
  const pendingSats = Math.floor((pendingMsat ?? 0) / 1000);
  const shareOf = (sats: number) => (to === undefined ? 1 : Math.min(1, Math.max(0, (sats - xp.fromSats) / (to - xp.fromSats))));
  const share = shareOf(xp.sats);
  const pendingShare = shareOf(xp.sats + pendingSats) - share;
  return (
    <div className={cn("flex items-center gap-3 border-t px-4 py-3", ACCENT_TINT)} data-testid="level">
      <div className={cn("grid size-8 shrink-0 place-items-center rounded-[10px] text-[15px] font-bold tabular-nums", ACCENT_FILL)}>{level}</div>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="flex flex-wrap justify-between gap-x-3 text-[13px]">
          <span className="font-semibold">{w.level(level)}</span>
          {to === undefined && <span className="text-muted-foreground">{w.topLevel}</span>}
        </div>
        <div
          role="progressbar"
          aria-label={to === undefined ? w.topLevel : w.level(level)}
          aria-valuemin={xp.fromSats}
          aria-valuemax={to ?? xp.sats}
          aria-valuenow={xp.sats}
          className="flex h-1.5 gap-[3px]"
        >
          {Array.from({ length: LEVEL_STEPS }, (_, i) => {
            const part = (x: number) => Math.min(1, Math.max(0, x * LEVEL_STEPS - i));
            const done = part(share);
            const coming = part(share + pendingShare) - done;
            return (
              <div key={i} className="flex flex-1 overflow-hidden rounded-full bg-foreground/10">
                {done > 0 && <div className={cn("h-full", ACCENT_FILL)} style={{ width: `${done * 100}%` }} />}
                {coming > 0 && <div className={cn("h-full opacity-40", ACCENT_FILL)} style={{ width: `${coming * 100}%` }} />}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/** Refusals that mean the task already left their hand: nothing to let go of. */
const ALREADY_GONE = new Set(["no_lease", "lease_closed", "lease_expired", "task_closed", "not_granted"]);

/**
 * The task in their hand: Continue, and Let go — asked first, in place (a
 * framed page has no modals) — which frees it whichever app draws it
 * (`task/skip { lease, all: true }`), so the other kinds of work open again.
 */
function InHand({ holding, title, onContinue, onGone }: { holding: NonNullable<WorkerInfo["holding"]>; title?: LocalText | undefined; onContinue: () => void; onGone: () => void }) {
  const w = useWorkerWords();
  const locale = useLocale();
  const skip = useStep("task/skip");
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const letGo = async () => {
    setError(null);
    try {
      await skip.run({ lease: holding.lease, all: true });
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      if (!ALREADY_GONE.has(taskErrorCode(e) ?? "")) {
        setError(refusalText(e, w) || errorText(e));
        return;
      }
    }
    setAsking(false);
    onGone();
  };
  return (
    <div className={cn("rounded-2xl border p-4", ACCENT_EDGE, ACCENT_TINT)} data-testid="in-hand">
      <div className="flex items-center gap-2">
        <button type="button" onClick={onContinue} className="min-w-0 flex-1 text-left">
          <div className="text-xs font-semibold tracking-wide text-brand uppercase">{w.inProgress}</div>
          <div className="truncate text-base font-semibold">{typeLabel(holding.type, title, locale)}</div>
        </button>
        {holding.lease && !asking && (
          <button
            type="button"
            aria-label={w.letGo}
            title={w.letGo}
            onClick={() => setAsking(true)}
            className="mr-4 grid size-8 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-[color:color-mix(in_oklab,var(--color-background-inverse,oklch(82.8%_0.189_84.429))_25%,transparent)] hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        )}
        <button type="button" onClick={onContinue} className="inline-flex shrink-0 items-center gap-1 text-sm font-semibold">
          {w.continue} <ChevronRight className="size-4" />
        </button>
      </div>
      {asking && (
        <div className={cn("mt-3 flex flex-col gap-2 border-t pt-3", ACCENT_EDGE)}>
          <p className="text-sm">{w.letGoAsk}</p>
          {error && <p className="text-sm text-destructive">{error}</p>}
          <div className="grid grid-cols-2 gap-2">
            <Button variant="outline" className="h-10 rounded-xl" disabled={skip.pending} onClick={() => setAsking(false)}>
              {w.keepIt}
            </Button>
            <Button className={cn("h-10 rounded-xl font-semibold", ACCENT_BUTTON)} disabled={skip.pending} onClick={() => void letGo()}>
              {skip.pending ? <Loader2 className="animate-spin" /> : <X />} {w.letGo}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

const TASK_CARD_ICON_MAP: Record<TaskCardIconName, ComponentType<{ className?: string; strokeWidth?: number }>> = {
  "book-open": BookOpen,
  briefcase: Briefcase,
  camera: Camera,
  "check-square": CheckSquare,
  "clipboard-list": ClipboardList,
  compass: Compass,
  eye: Eye,
  "file-text": FileText,
  folder: Folder,
  globe: Globe,
  headphones: Headphones,
  image: Image,
  languages: Languages,
  layers: Layers,
  "list-checks": ListChecks,
  lock: Lock,
  "map-pin": MapPin,
  "message-square": MessageSquare,
  mic: Mic,
  pencil: Pencil,
  "scan-text": ScanText,
  search: Search,
  sparkles: Sparkles,
  tag: Tag,
  video: Video,
  zap: Zap,
};

/** Visual leading media for a task card: renders the task/app thumbnail image
 *  when available, falling back cleanly to a crisp branded icon tile. */
function TaskCardVisual({ type, muted }: { type: WorkerType; muted: boolean }) {
  const [thumbError, setThumbError] = useState(false);
  useEffect(() => {
    setThumbError(false);
  }, [type.thumbnail]);

  if (type.thumbnail && !thumbError) {
    return (
      <div className="size-14 shrink-0 overflow-hidden rounded-xl border bg-muted" data-testid="task-card-thumbnail">
        <img
          src={type.thumbnail}
          alt=""
          className="size-full object-cover"
          onError={() => setThumbError(true)}
        />
      </div>
    );
  }

  const Icon = TASK_CARD_ICON_MAP[taskCardIconName(type)];
  return (
    <div
      className={cn(
        "grid size-12 shrink-0 place-items-center rounded-xl",
        muted ? "bg-muted text-muted-foreground" : cn(ACCENT_TINT, "text-brand"),
      )}
      aria-hidden
      data-testid="task-card-icon"
    >
      <Icon className="size-5" strokeWidth={1.9} />
    </div>
  );
}

/** One kind of work on the home screen: visual icon or thumbnail, task type
 *  name (+ step badge when applicable), and concise description — respecting
 *  `/branding` tokens in dark and light modes. `blocked` while a task of
 *  another kind is in their hand: the server hands out no other until it is
 *  answered or skipped. */
function TypeRow({
  type,
  onStart,
  blocked = false,
  seenIntro = false,
}: {
  type: WorkerType;
  onStart: () => void;
  blocked?: boolean;
  seenIntro?: boolean;
  app?: string;
}) {
  const w = useWorkerWords();
  const locale = useLocale();
  const locked = Boolean(type.locked);
  const waiting = type.waiting ?? 0;
  const step = typeStepBadge(type, w, {
    seenIntro,
    labelOfType: (n, title) => typeLabel(n, title, locale),
  });
  const description = taskCardDescription(type, (text) => localText(text, locale));
  const now = locked
    ? undefined
    : blocked
      ? w.finishFirst
      : type.standing || type.phase === "practicing" || type.phase === "qualifying"
        ? undefined
        : waiting > 0
          ? w.waiting(waiting)
          : w.noneNow;
  const ready = !blocked && !locked && waiting > 0;
  const disabled = blocked || locked;
  return (
    <button
      type="button"
      onClick={onStart}
      disabled={disabled}
      data-testid="task-card"
      className={cn(
        "group flex w-full items-center gap-3.5 rounded-2xl border bg-card p-3.5 text-left shadow-sm transition-colors",
        disabled ? "cursor-not-allowed opacity-55" : "hover:bg-muted/40 active:bg-muted/60",
      )}
    >
      <TaskCardVisual type={type} muted={disabled} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate text-base leading-snug font-semibold text-foreground">
            {typeLabel(type.name, type.title, locale)}
          </span>
          {step && (
            <Badge
              tone={step.tone === "done" ? "done" : step.tone === "accent" ? "accent" : undefined}
              data-testid="type-step-badge"
            >
              {step.tone === "locked" && <Lock className="mr-1 size-3 shrink-0" />}
              {step.label}
            </Badge>
          )}
        </div>
        {description && (
          <p className="mt-0.5 line-clamp-2 text-[13px] leading-snug text-muted-foreground" data-testid="task-card-description">
            {description}
          </p>
        )}
        {now && (
          <div className="mt-1">
            <span className={cn("text-xs", ready ? "font-medium text-success" : "text-muted-foreground")}>{now}</span>
          </div>
        )}
      </div>
      <span aria-hidden className="shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5">
        {locked ? <Lock className="size-4" /> : <ChevronRight className="size-4" />}
      </span>
    </button>
  );
}

/** One of their tasks, to be read at a glance: what it asked, its kind and
 *  when it was sent (or started, while in hand), to the minute; how it
 *  stands and what it earned. An answer sent back says why once, in words
 *  (`sentBackReason`: never a workflow's code). What its workflow told them
 *  (`WorkReply`) follows in plain text. Practice items show their result
 *  (✓/✗, right answer, explain); missed checks show ✗ + explain/note only,
 *  never the right answer. */
function HistoryRow({ item, title }: { item: WorkerHistoryItem; title?: LocalText | undefined }) {
  const w = useWorkerWords();
  const locale = useLocale();
  const fmt = useFormats();
  const sats = useSatsWithFiat();
  const e = item.earned;
  const fb = item.feedback;
  let badge: ReactNode;
  if (item.status === "open") badge = <Badge tone="accent">{w.inProgress}</Badge>;
  else if (fb?.kind === "practice") badge = <Badge tone={fb.passed ? "done" : "warn"}>{fb.passed ? `✓ ${w.practicePassedBadge}` : `✗ ${w.practiceFailedBadge}`}</Badge>;
  else if (item.review?.verdict === "rejected") badge = <Badge tone="warn">{w.sentBack}</Badge>;
  else if (fb?.kind === "check") badge = <Badge tone="warn">✗ {w.missedCheckBadge}</Badge>;
  else if (item.pending) badge = <Badge>{w.held}</Badge>;
  else if (!e) badge = <Badge tone="done">{w.sent}</Badge>;
  else if (e.takenBack) badge = <Badge tone="warn">{w.notPaid}</Badge>;
  else if (e.releases > Date.now()) badge = <Badge>{w.heldClears(fmt.day(e.releases))}</Badge>;
  else badge = <Badge tone="done">{w.cleared}</Badge>;

  const fbExplain = fb?.explain ? localText(fb.explain, locale) : undefined;
  const fbNote = fb?.note?.trim() || undefined;
  // Never expose an expected/right answer on a hidden check — only on practice items.
  const fbExpected = fb?.kind === "practice" ? formatExpectedSummary(fb.expected, w) : undefined;
  const hasFeedbackDetails = Boolean(fbExpected || fbExplain || fbNote);
  const said = item.reply ? taskAsk(item.reply.show, locale) : undefined;
  const reason = sentBackReason(item.review, said);
  const kind = typeLabel(item.type, title, locale);
  const when = item.status === "open" ? w.takenAt(fmt.when(item.taken)) : w.sentAt(fmt.when(item.closed ?? item.taken));

  return (
    <li className={cn("flex min-w-0 items-center gap-3 px-4 py-3", (item.reply || reason || hasFeedbackDetails) && "flex-wrap")} data-testid="history-row">
      <div className="min-w-0 flex-1">
        <div className="truncate text-[15px] font-medium">{localText(item.ask, locale) ?? kind}</div>
        <div className="truncate text-xs text-muted-foreground">{item.ask ? `${kind} · ${when}` : when}</div>
      </div>
      <div className="flex flex-col items-end gap-1">
        {e && <span className={cn("text-sm font-semibold tabular-nums", e.takenBack && "text-muted-foreground line-through")}>+{sats(e.msat)}</span>}
        {item.pending && <span className="text-sm font-semibold text-muted-foreground tabular-nums">+{sats(item.pending.msat)}</span>}
        {badge}
      </div>
      {hasFeedbackDetails && (
        <div className="w-full min-w-0 space-y-1 rounded-xl bg-muted/40 px-3 py-2 text-sm [overflow-wrap:anywhere]" data-testid="history-feedback">
          {fbExpected && <div className="font-medium text-foreground">{w.historyRightAnswer(fbExpected)}</div>}
          {fbExplain && <div className="text-muted-foreground whitespace-pre-line">{fbExplain}</div>}
          {fbNote && fbNote !== fbExplain && <div className="text-muted-foreground whitespace-pre-line">{fbNote}</div>}
        </div>
      )}
      {reason && <p className="m-0 w-full min-w-0 text-sm [overflow-wrap:anywhere] text-warning" data-testid="history-fix">{reason.text}</p>}
      {item.reply && <WorkReply item={item} reply={item.reply} said={reason?.fromReply ? undefined : said} />}
    </li>
  );
}

/** Their grouped work (`task/reply`'s `group`: a book its pages): one row a
 *  group, the ones still going first, the finished ones under their own
 *  heading when both exist. `appOf`: the app that draws a type, when it is
 *  another one — its groups open there. */
function WorkGroups({ groups, all, titleOf, appOf }: { groups: WorkerTaskGroup[]; all: boolean; titleOf: (type: string) => LocalText | undefined; appOf: (type: string) => string | undefined }) {
  const w = useWorkerWords();
  const { active, done } = splitGroups(groups);
  const list = (gs: WorkerTaskGroup[]) => (
    <ul className="flex flex-col divide-y rounded-2xl border bg-card" data-testid="work-groups">
      {gs.map((g) => (
        <GroupRow key={`${g.type}\u0000${g.group}`} group={g} all={all} titleOf={titleOf} app={appOf(g.type)} />
      ))}
    </ul>
  );
  const heading = (text: string) => <h3 className="mt-1 text-[13px] font-medium text-muted-foreground">{text}</h3>;
  if (groups.length === 0) return null;
  return (
    <>
      {done.length > 0 && active.length > 0 && heading(w.inProgress)}
      {active.length > 0 && list(active)}
      {done.length > 0 && active.length > 0 && heading(w.completed)}
      {done.length > 0 && list(done)}
    </>
  );
}

/** One group: its name, earnings and how its answers were judged; opened,
 *  its answers (each a history row). Its answers are read with the row, so
 *  the earnings are the group's all, not the newest fifty's. A group of a
 *  type another app draws has Open: that app, opened on the type and the
 *  group (`appLink(app, { type, group })`), where the work goes on. */
function GroupRow({ group, all, titleOf, app }: { group: WorkerTaskGroup; all: boolean; titleOf: (type: string) => LocalText | undefined; app?: string | undefined }) {
  const w = useWorkerWords();
  const fmt = useFormats();
  const host = useHost();
  const [open, setOpen] = useState(false);
  const read = useTaskHistory({ group: group.group, all });
  const pages = read.data?.items ?? [];
  const { earnedMsat, pendingMsat } = groupEarnings(pages);
  return (
    <li className="min-w-0">
      <div className="flex w-full min-w-0 items-center">
        <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className={cn("flex min-w-0 flex-1 items-center gap-3 py-3 pl-4 text-left", app ? "pr-2" : "pr-4")}>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[15px] font-medium">{group.group}</div>
            <div className="truncate text-xs text-muted-foreground">{groupSummary(group, w)}</div>
          </div>
          <div className="flex flex-col items-end gap-0.5 tabular-nums">
            {earnedMsat > 0 && <span className="text-sm font-semibold">+{fmt.sats(earnedMsat)}</span>}
            {pendingMsat > 0 && <span className="text-sm font-semibold text-muted-foreground">+{fmt.sats(pendingMsat)}</span>}
          </div>
          <ChevronDown className={cn("size-4 shrink-0 transition-transform", open && "rotate-180")} />
        </button>
        {app && (
          <button
            type="button"
            onClick={() => void host.openLink(appLink(app, { type: group.type, group: group.group }))}
            className="mr-3 inline-flex h-8 shrink-0 items-center gap-1 rounded-full border px-3 text-[13px] font-semibold active:bg-muted/60"
            data-testid="group-open"
          >
            {w.openIn} <ArrowUpRight className="size-3.5" />
          </button>
        )}
      </div>
      {open && (
        <ul className="flex flex-col divide-y border-t bg-muted/20" data-testid="group-pages">
          {read.isLoading && (
            <li className="flex justify-center px-4 py-3">
              <Loader2 className="size-4 animate-spin text-muted-foreground" />
            </li>
          )}
          {pages.map((i) => (
            <HistoryRow key={i.lease} item={i} title={titleOf(i.type)} />
          ))}
        </ul>
      )}
    </li>
  );
}

/** What the task's workflow told them on a history row, as plain text:
 *  its message (`said`, left out when the row already says it), its fields
 *  in words (`plainFields`), and its photos or files behind "See the photo"
 *  — read only when opened, so a long list loads none. */
function WorkReply({ item, reply, said }: { item: Pick<WorkerHistoryItem, "lease">; reply: TaskReply; said: string | undefined }) {
  const w = useWorkerWords();
  const [open, setOpen] = useState(false);
  const fields = plainFields(reply.show);
  const files = reply.files ?? [];
  const pictures = files.filter(isPicture).length;
  if (!said && fields.length === 0 && files.length === 0) return null;
  return (
    <div className="flex w-full max-w-full min-w-0 basis-full flex-col gap-1.5 text-sm text-muted-foreground" data-testid="history-reply">
      {said && <p className="m-0 [overflow-wrap:anywhere]">{said}</p>}
      {fields.map(([k, v]) => (
        <p key={k} className="m-0 [overflow-wrap:anywhere]">
          {labelOf(k)}: <span className="text-foreground">{v}</span>
        </p>
      ))}
      {files.length > 0 && (
        <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="inline-flex items-center gap-1 self-start text-[13px] font-medium text-foreground">
          {open ? w.hide : pictures === files.length ? w.seePictures(pictures) : w.seeFiles(files.length)}
          <ChevronDown className={cn("size-4 shrink-0 transition-transform", open && "rotate-180")} />
        </button>
      )}
      {open && files.map((f) => <ReplyFile key={f.path} item={item} file={f} />)}
    </div>
  );
}

/**
 * What a workflow told the worker after their answer (its `task/reply`):
 * `show.ask` or `show.title` as a line, `show`'s other plain fields, its
 * pictures drawn and any other file named. Its files are read through the
 * answered lease (`useTaskFile(item, path)`); a page whose answers' replies
 * it shows grants `task/history` and `task/file`. A page that reads them
 * another way (the Workers app, through `staff/file`) passes `file`, which draws
 * each one, and no `item`. `plain`: for the worker, only its fields in words
 * (`plainFields`), never a workflow's codes.
 */
export function TaskReplyView({ item, reply, file, plain = false, className }: { item?: Pick<WorkerHistoryItem, "lease">; reply: TaskReply; file?: (f: TaskReplyFile) => ReactNode; plain?: boolean; className?: string }) {
  const locale = useLocale();
  const heading = taskAsk(reply.show, locale);
  const fields = plain ? plainFields(reply.show) : shownFields(reply.show);
  return (
    <div className={cn("flex w-full max-w-full min-w-0 flex-col gap-2.5", className)} data-testid="task-reply">
      {heading && <p className="m-0 text-[15px] leading-snug font-medium [overflow-wrap:anywhere]">{heading}</p>}
      {fields.length > 0 && (
        <dl className="m-0 w-full max-w-full min-w-0 grid grid-cols-1 gap-y-2.5 sm:grid-cols-[minmax(auto,max-content)_minmax(0,1fr)] sm:gap-x-4 sm:gap-y-2 text-sm">
          {fields.map(([k, v]) => (
            <div key={k} className="min-w-0 sm:contents">
              <dt className="text-[13px] text-muted-foreground sm:max-w-[12rem] sm:truncate sm:text-sm sm:whitespace-nowrap" title={labelOf(k)}>{labelOf(k)}</dt>
              <dd className="m-0 min-w-0 font-medium [overflow-wrap:anywhere] break-words whitespace-pre-line">{v}</dd>
            </div>
          ))}
        </dl>
      )}
      {(reply.files ?? []).map((f) => (file ? <Fragment key={f.path}>{file(f)}</Fragment> : <ReplyFile key={f.path} item={item} file={f} />))}
    </div>
  );
}

/** A reply's file is a picture by its type, or by its name's ending. */
const isPicture = (f: TaskReplyFile) => f.mediaType.startsWith("image/") || IMAGE_PATH.test(f.name) || IMAGE_PATH.test(f.path);

/** One file of a reply: a picture drawn as a thumbnail (its name is the
 *  workflow's, not the worker's: only its alt), anything else (or a picture
 *  that cannot be read here) named. */
function ReplyFile({ item, file }: { item?: Pick<WorkerHistoryItem, "lease">; file: TaskReplyFile }) {
  const picture = isPicture(file);
  // A reply of a task another app draws (the dashboard lists every app's) reads too.
  const read = useTaskFileUrl(item, file.path, { enabled: picture, all: true });
  if (picture && !read.error) {
    return (
      <figure className="m-0 w-full max-w-full min-w-0 overflow-hidden rounded-2xl border bg-muted/50">
        {read.url ? <img src={read.url} alt={file.name} className="max-h-60 w-full object-contain sm:max-h-80" /> : <div className="aspect-square max-h-60 w-full animate-pulse bg-muted" />}
      </figure>
    );
  }
  return (
    <div className="flex w-full max-w-full min-w-0 items-center gap-2 rounded-xl border bg-muted/40 px-3 py-2 text-sm">
      <FileText className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{file.name}</span>
    </div>
  );
}

/** How often the screen after an answer reads the worker's history again,
 *  for the workflow's reply. */
const REPLY_POLL_MS = 4_000;
/** How long it asks: most workflows never reply, and an image model has
 *  answered well before. A reply later shows on the task's history row. */
const REPLY_WAIT_MS = 120_000;

/** The workflow's reply to an answer just sent, drawn once it comes while
 *  the worker is still here, for up to `REPLY_WAIT_MS`; nothing until then,
 *  so a type whose workflow never replies shows nothing more. */
function SentReply({ lease }: { lease: string }) {
  const w = useWorkerWords();
  const [done, setDone] = useState(false);
  const history = useTaskHistory({ refetchInterval: done ? false : REPLY_POLL_MS });
  const item = history.data?.items.find((i) => i.lease === lease);
  const reply = item?.reply;
  // A reply, a page that cannot read its history, or the wait over: stop asking.
  useEffect(() => {
    if (reply || history.error) setDone(true);
  }, [reply, history.error]);
  useEffect(() => {
    const timer = setTimeout(() => setDone(true), REPLY_WAIT_MS);
    return () => clearTimeout(timer);
  }, []);
  if (!item || !reply) return null;
  return (
    <div className={cn("relative mt-4 w-full rounded-2xl border bg-card p-4 text-left shadow-sm", ACCENT_EDGE)}>
      <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold tracking-wide text-brand uppercase">
        <MessageSquare className="size-3.5" /> {w.reply}
      </div>
      <TaskReplyView item={item} reply={reply} plain />
    </div>
  );
}

function Badge({ children, tone, ...rest }: { children: ReactNode; tone?: "accent" | "done" | "warn" | "error"; "data-testid"?: string }) {
  return (
    <span
      {...rest}
      className={cn(
        "inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap",
        !tone && "text-muted-foreground",
        tone === "accent" && cn("text-foreground", ACCENT_EDGE, ACCENT_TINT),
        tone === "done" && "border-success/35 bg-success/10 text-success",
        tone === "warn" && "border-warning/35 bg-warning/10 text-warning",
        tone === "error" && "border-destructive/35 bg-destructive/10 text-destructive",
      )}
    >
      {children}
    </span>
  );
}

/** Back to the dashboard, at the bottom of a screen between tasks. */
function BackBar({ onBack }: { onBack: () => void }) {
  const w = useWorkerWords();
  return (
    <Button variant="outline" className="h-12 w-full rounded-xl text-base" onClick={onBack}>
      <ArrowLeft /> {w.backToWork}
    </Button>
  );
}

/** A whole screen between tasks: a mark, a heading, a line, and what to do
 *  in the bar at the bottom. */
function Screen({ icon, heading, text, bar, tone = "accent", children }: { icon: ReactNode; heading: string; text?: ReactNode; bar?: ReactNode; tone?: "accent" | "done" | "warn" | "error"; children?: ReactNode }) {
  return (
    <div className="flex flex-1 flex-col" role={tone === "error" ? "alert" : "status"}>
      <div className="relative flex flex-1 flex-col items-center justify-center gap-3 px-1 py-10 text-center">
        <div
          className={cn(
            "relative grid size-22 place-items-center rounded-[26px] border [&_svg]:size-10",
            tone === "accent" && cn("text-foreground", ACCENT_EDGE, ACCENT_TINT),
            tone === "done" && "border-transparent bg-success text-background",
            tone === "warn" && "border-warning/35 bg-warning/10 text-warning",
            tone === "error" && "border-destructive/35 bg-destructive/10 text-destructive",
          )}
        >
          {icon}
        </div>
        <h1 className="relative mt-2 text-2xl font-semibold tracking-tight text-balance">{heading}</h1>
        {text && <div className="relative max-w-sm text-[15px] leading-relaxed text-muted-foreground">{text}</div>}
        {children}
      </div>
      {bar && <div className="sticky bottom-0 bg-background pt-2 pb-[max(1rem,env(safe-area-inset-bottom))]">{bar}</div>}
    </div>
  );
}

/** The next task on its way, before the server has said whether there is
 *  one: nothing for a moment (most arrive at once), then a small spinner —
 *  never "no tasks right now" before it is known. */
function LoadingNext({ bar }: { bar: ReactNode }) {
  const w = useWorkerWords();
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), 200);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className="flex flex-1 flex-col" role="status" aria-label={w.oneMoment}>
      <div className="flex flex-1 items-center justify-center py-10">{shown && <Loader2 className="size-6 animate-spin text-muted-foreground" />}</div>
      <div className="sticky bottom-0 bg-background pt-2 pb-[max(1rem,env(safe-area-inset-bottom))]">{bar}</div>
    </div>
  );
}

/** After an answer: sent, what it earned (held until it clears), the answer
 *  as given, and Next task. */
function SentScreen({ sent, next, onNext, onHome }: { sent: Sent; next: boolean; onNext: () => void; onHome: () => void }) {
  const w = useWorkerWords();
  const locale = useLocale();
  const fmt = useFormats();
  const rows = answerRows(sent.answer, sent.schema, w, locale);
  const urls = useObjectUrls(sent.photos);
  const test = sent.test;
  const more = test ? test.n < test.of && next : next;
  return (
    <Screen
      tone={test ? "accent" : "done"}
      icon={test ? <Send className="size-9" strokeWidth={2} /> : <Check className="size-10" strokeWidth={2.5} />}
      heading={test ? w.testSent(test.n, test.of) : w.thanks}
      {...(test ? {} : { text: sent.msat > 0 ? (sent.onOk ? w.earnedOnOk : w.earnedHeld) : w.answerIn })}
      bar={
        <div className="flex flex-col gap-2">
          <Button className={cn("h-12 w-full rounded-xl text-base font-semibold", ACCENT_BUTTON)} onClick={more ? onNext : onHome}>
            {more ? (
              <>
                {w.nextTask} <span aria-hidden>→</span>
              </>
            ) : (
              w.done
            )}
          </Button>
          {more && (
            <Button variant="ghost" className="h-10 w-full rounded-xl text-sm text-muted-foreground" onClick={onHome}>
              {w.backToWork}
            </Button>
          )}
        </div>
      }
    >
      {test && sent.msat > 0 && (
        <p className="relative inline-flex items-center gap-1.5 text-sm font-medium text-muted-foreground tabular-nums">
          <Zap className="size-4 text-brand" /> {w.testPay(fmt.sats(sent.msat))}
        </p>
      )}
      {!test && sent.msat > 0 && (
        <div className="relative mt-2 flex w-full flex-col items-center gap-2">
          <PayPill msat={sent.msat} earned big className="justify-center" />
          <span className="inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[13px] font-medium text-muted-foreground">
            <Clock className="size-3.5" /> {w.held}
          </span>
        </div>
      )}
      {(rows.length > 0 || urls.length > 0) && (
        <div className="relative mt-4 w-full rounded-2xl border bg-card p-4 text-left shadow-sm">
          <div className="mb-2 text-xs font-semibold tracking-wide text-brand uppercase">{w.yourAnswer}</div>
          {urls.length > 0 && (
            <div className="mb-3 flex gap-2">
              {urls.map((u, i) => (
                <img key={u} src={u} alt={w.photo(i + 1)} className="size-16 rounded-xl border object-cover" />
              ))}
            </div>
          )}
          {rows.length > 0 && (
            <dl className="flex min-w-0 flex-col gap-2.5 text-sm">
              {rows.map(([k, v]) => (
                <div key={k} className="min-w-0">
                  <dt className="text-[13px] text-muted-foreground">{k}</dt>
                  <dd className="m-0 min-w-0 font-medium [overflow-wrap:anywhere] break-words">{v}</dd>
                </div>
              ))}
            </dl>
          )}
        </div>
      )}
      {sent.lease && <SentReply lease={sent.lease} />}
    </Screen>
  );
}

/** An answer as label and value, in its schema's order and words. */
function answerRows(answer: Record<string, unknown>, schema: unknown, w: WorkerWords, locale?: string | null): Array<[string, string]> {
  const fields = formProblem(schema) ? [] : fieldsOf(schema as FormSchema, { other: false, locale });
  const out: Array<[string, string]> = [];
  for (const f of fields) {
    const v = answer[f.name];
    if (v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length)) continue;
    const text = (x: unknown) => f.enumLabels?.[String(x)] ?? String(x);
    out.push([f.label ?? labelOf(f.name), typeof v === "boolean" ? (v ? w.yes : w.no) : Array.isArray(v) ? v.map(text).join(", ") : text(v)]);
  }
  return out;
}

/** Segmented progress bar heading a first-time worker's starter run. */
function OnboardingProgressBar({ segments, filled }: { segments: number; filled: number }) {
  return (
    <div
      role="progressbar"
      aria-valuemin={1}
      aria-valuemax={segments}
      aria-valuenow={filled}
      className="flex h-1.5 w-full gap-1.5"
      data-testid="onboarding-progress"
    >
      {Array.from({ length: segments }, (_, i) => (
        <div
          key={i}
          className={cn(
            "h-full flex-1 rounded-full transition-colors",
            i < filled ? ACCENT_FILL : "bg-foreground/15",
          )}
        />
      ))}
    </div>
  );
}

/** Brand-adaptive organic dual-lobe visual mark for Screen 1 of onboarding. */
function OnboardingMark() {
  return (
    <div aria-hidden className="my-4 flex items-center justify-center">
      <svg viewBox="0 0 240 160" className="h-36 w-56 max-w-full overflow-visible">
        <path
          d="M 88 22 C 118 22, 134 48, 130 82 C 126 118, 102 140, 68 136 C 34 132, 18 104, 24 72 C 30 40, 56 22, 88 22 Z"
          fill="var(--color-background-inverse, oklch(82.8% 0.189 84.429))"
        />
        <path
          d="M 150 28 C 184 26, 214 52, 212 88 C 210 124, 182 144, 148 138 C 116 132, 102 106, 106 74 C 110 44, 124 30, 150 28 Z"
          fill="currentColor"
          fillOpacity="0.32"
        />
        <circle cx="118" cy="82" r="28" fill="var(--background)" />
      </svg>
    </div>
  );
}

/** Screen 1 of first-time user onboarding: bold hero headline, subline, visual
 *  mark, and a single full-width primary CTA ("Try your first challenge"). */
function OnboardingWelcome({
  kicker,
  subline,
  onStart,
}: {
  kicker: string;
  subline: string;
  onStart: () => void;
}) {
  const w = useWorkerWords();
  return (
    <div className="flex flex-1 flex-col justify-between pt-3" data-testid="onboarding-welcome">
      <div className="flex flex-col gap-4">
        <div className="text-xs font-medium tracking-wider text-muted-foreground uppercase">{kicker}</div>
        <h1 className="text-[40px] leading-[1.05] font-bold tracking-[-0.03em] text-balance sm:text-[44px]">
          <span className="block">{w.onboardingHeadlinePrefix}</span>
          <span className="block text-[color:var(--color-background-inverse,oklch(82.8%_0.189_84.429))]">{w.onboardingHeadlineAccent}</span>
        </h1>
        <p className="m-0 max-w-md text-lg leading-snug text-muted-foreground whitespace-pre-line">{subline}</p>
      </div>

      <OnboardingMark />

      <div className="flex flex-col items-center gap-3 pt-4">
        <Button
          type="button"
          className={cn("h-14 w-full rounded-2xl text-base font-semibold", ACCENT_BUTTON)}
          onClick={onStart}
          data-testid="onboarding-cta"
        >
          {w.onboardingCta}
        </Button>
        <p className="m-0 text-center text-xs text-muted-foreground">{w.onboardingFootnote}</p>
      </div>
    </div>
  );
}

/** First-open "how to do this well" intro screen for a task type, remembered
 *  per viewer via `useAppState` so it shows once per type. */
function TypeIntroScreen({
  title,
  text,
  primaryLabel,
  onStart,
  secondaryLabel,
  onSecondary,
}: {
  title: string;
  text: string;
  primaryLabel: string;
  onStart: () => void;
  secondaryLabel?: string;
  onSecondary?: () => void;
}) {
  const w = useWorkerWords();
  return (
    <div className="flex flex-1 flex-col justify-between gap-6 py-4" data-testid="type-intro">
      <div className="flex flex-col gap-4">
        <div className={cn("grid size-14 place-items-center rounded-2xl border", ACCENT_EDGE, ACCENT_TINT)}>
          <BookOpen className="size-7 text-foreground" />
        </div>
        <div className="flex flex-col gap-1">
          <div className="text-xs font-semibold tracking-wide text-brand uppercase">{w.introHeading}</div>
          <h1 className="text-2xl font-bold tracking-tight text-balance">{title}</h1>
        </div>
        <div className="rounded-2xl border bg-card p-4 text-[15px] leading-relaxed text-card-foreground whitespace-pre-line shadow-sm">
          {text}
        </div>
      </div>

      <div className="sticky bottom-0 flex flex-col gap-2 bg-background pt-2 pb-[max(1rem,env(safe-area-inset-bottom))]">
        <Button type="button" className={cn("h-12 w-full rounded-xl text-base font-semibold", ACCENT_BUTTON)} onClick={onStart} data-testid="intro-start">
          {primaryLabel} <span aria-hidden>→</span>
        </Button>
        {secondaryLabel && onSecondary && (
          <Button type="button" variant="outline" className="h-11 w-full rounded-xl text-sm font-medium" onClick={onSecondary}>
            {secondaryLabel}
          </Button>
        )}
      </div>
    </div>
  );
}

/** Status banner shown above a task while practicing or qualifying. */
function TaskPhaseBanner({ text, practice }: { text: string; practice: boolean }) {
  return (
    <div
      className={cn(
        "inline-flex w-fit items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold tracking-wide",
        practice ? cn(ACCENT_EDGE, ACCENT_TINT, "text-foreground") : "border-border bg-muted/60 text-foreground",
      )}
      data-testid="task-phase-banner"
    >
      {text}
    </div>
  );
}

/** Result screen after submitting a practice answer: ✓ / ✗ (or pending note
 *  for async photo/step graders), expected answer (or rubric/intro for photo
 *  types), localized `explain`, and action buttons. */
function PracticeResultScreen({
  sent,
  primaryLabel,
  onPrimary,
  secondaryLabel,
  onSecondary,
  tertiaryLabel,
  onTertiary,
}: {
  sent: Sent;
  primaryLabel: string;
  onPrimary: () => void;
  secondaryLabel?: string;
  onSecondary?: () => void;
  tertiaryLabel?: string;
  onTertiary?: () => void;
}) {
  const w = useWorkerWords();
  const locale = useLocale();
  const fb = sent.practice;
  const pending = Boolean(fb?.pending || (fb && fb.passed === undefined));
  const passed = fb?.passed === true;
  const explain = fb?.explain ? localText(fb.explain, locale) : undefined;
  const note = fb?.note?.trim() || undefined;

  const expectedObj = fb?.expected && typeof fb.expected === "object" && !Array.isArray(fb.expected)
    ? (fb.expected as Record<string, unknown>)
    : undefined;
  const expectedRows = expectedObj ? answerRows(expectedObj, sent.schema, w, locale) : [];
  const expectedSummary = expectedRows.length === 0 ? formatExpectedSummary(fb?.expected, w) : undefined;
  const rubricFallback = !expectedRows.length && !expectedSummary && sent.hasAttachments ? localText(sent.typeIntro, locale) : undefined;

  const tone: "done" | "warn" | "accent" = pending ? "accent" : passed ? "done" : "warn";
  const icon = pending ? (
    <Clock className="size-10" />
  ) : passed ? (
    <Check className="size-10" strokeWidth={2.5} />
  ) : (
    <X className="size-10" strokeWidth={2.5} />
  );
  const heading = pending ? w.practicePending : passed ? w.practiceCorrect : w.practiceWrong;

  return (
    <div className="flex flex-1 flex-col" data-testid="practice-result">
      <Screen
        tone={tone}
        icon={icon}
        heading={heading}
        {...(pending ? { text: w.practicePendingNote } : {})}
        bar={
          <div className="flex flex-col gap-2">
            <Button type="button" className={cn("h-12 w-full rounded-xl text-base font-semibold", ACCENT_BUTTON)} onClick={onPrimary} data-testid="practice-primary-btn">
              {primaryLabel} <span aria-hidden>→</span>
            </Button>
            {secondaryLabel && onSecondary && (
              <Button type="button" variant="outline" className="h-11 w-full rounded-xl text-sm font-medium" onClick={onSecondary} data-testid="practice-secondary-btn">
                {secondaryLabel}
              </Button>
            )}
            {tertiaryLabel && onTertiary && (
              <Button type="button" variant="ghost" className="h-10 w-full rounded-xl text-sm text-muted-foreground" onClick={onTertiary}>
                {tertiaryLabel}
              </Button>
            )}
          </div>
        }
      >
        {(expectedRows.length > 0 || expectedSummary || rubricFallback) && (
          <div className="relative mt-3 w-full rounded-2xl border bg-card p-4 text-left shadow-sm" data-testid="practice-expected">
            <div className="mb-1.5 text-xs font-semibold tracking-wide text-brand uppercase">
              {rubricFallback ? w.whatWeLookFor : w.rightAnswer}
            </div>
            {expectedRows.length > 0 ? (
              <dl className="flex min-w-0 flex-col gap-2 text-sm">
                {expectedRows.map(([k, v]) => (
                  <div key={k} className="min-w-0">
                    <dt className="text-[13px] text-muted-foreground">{k}</dt>
                    <dd className="m-0 min-w-0 font-medium [overflow-wrap:anywhere] break-words">{v}</dd>
                  </div>
                ))}
              </dl>
            ) : (
              <p className="m-0 text-sm font-medium whitespace-pre-line [overflow-wrap:anywhere]">{expectedSummary ?? rubricFallback}</p>
            )}
          </div>
        )}
        {(explain || note) && (
          <div className="relative mt-2 w-full rounded-2xl border bg-muted/40 p-4 text-left text-sm leading-relaxed" data-testid="practice-explain">
            <div className="mb-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase">{w.whyLabel}</div>
            {explain && <p className="m-0 whitespace-pre-line [overflow-wrap:anywhere]">{explain}</p>}
            {note && note !== explain && <p className="m-0 mt-1 text-muted-foreground whitespace-pre-line [overflow-wrap:anywhere]">{note}</p>}
          </div>
        )}
      </Screen>
    </div>
  );
}


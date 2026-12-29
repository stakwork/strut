// Small pieces every card shares: a status pill, an icon button with its
// label as a tooltip, a quiet notice line, a copy button, a chat title
// edited in place, what a tap opened brought into view on a phone, and the
// comet that says Jamie is working.
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Check, Copy, ExternalLink, MapPin } from "lucide-react";
import { cn } from "@/lib/utils";
import type { placeOf } from "../lib/embed";
import type { Tone } from "../lib/jobs";

/** Narrower than this (a phone, or a host's side panel open beside the
 *  page), the chat list is a drawer and what a tap opens is brought into view. */
export const NARROW = 768;

/** Bring what a tap just opened (a screenshot, a card's content) to the top
 *  of the thread on a narrow screen, where it would land below the fold.
 *  Wide, the thread stays where the person left it. Usable as a `ref`. */
export function reveal(el: Element | null) {
  if (el && typeof window !== "undefined" && window.matchMedia?.(`(max-width: ${NARROW - 1}px)`).matches) {
    el.scrollIntoView({ block: "start", behavior: "smooth" });
  }
}

/** The drops of the working comet, head first. */
const COMET_DROPS = [3.2, 2.7, 2.3, 1.9, 1.5];

/** Jamie at work: drops chase round a ring, the tail stretching into
 *  droplets as it speeds up and joining the head as it slows. The goo filter
 *  blurs them, then cuts the blur back to a hard edge, so drops near each
 *  other join with a liquid neck. The motion is `.jamie-comet` in styles.css. */
export function WorkingComet({ className }: { className?: string }) {
  const goo = `jamie-goo-${useId().replace(/[^\w-]/g, "")}`;
  return (
    <svg viewBox="0 0 24 24" className={cn("jamie-comet shrink-0", className)} aria-hidden="true">
      <defs>
        <filter id={goo} x="-50%" y="-50%" width="200%" height="200%" colorInterpolationFilters="sRGB">
          <feGaussianBlur in="SourceGraphic" stdDeviation="1.6" />
          <feColorMatrix values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 18 -7" />
        </filter>
      </defs>
      <g filter={`url(#${goo})`} fill="currentColor">
        {COMET_DROPS.map((r) => <circle key={r} cx="19" cy="12" r={r} />)}
      </g>
    </svg>
  );
}

export const TONE: Record<Tone, string> = {
  running: "bg-sky-500/10 text-sky-700 ring-sky-500/20 dark:text-sky-300",
  ok: "bg-emerald-500/10 text-emerald-700 ring-emerald-500/20 dark:text-emerald-300",
  attention: "bg-amber-500/10 text-amber-700 ring-amber-500/20 dark:text-amber-300",
  failed: "bg-rose-500/10 text-rose-700 ring-rose-500/20 dark:text-rose-300",
  muted: "bg-muted text-muted-foreground ring-border",
  merged: "bg-violet-500/10 text-violet-700 ring-violet-500/20 dark:text-violet-300",
};

export function Pill({ tone, children, title, spin }: { tone: Tone; children: ReactNode; title?: string; spin?: boolean }) {
  return (
    <span
      title={title}
      className={cn("inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-none ring-1 ring-inset", TONE[tone])}
    >
      {spin && <span className="size-1.5 animate-pulse rounded-full bg-current" aria-hidden />}
      {children}
    </span>
  );
}

export function IconButton({
  label,
  onClick,
  children,
  disabled,
  pressed,
  className,
}: {
  label: string;
  onClick?: () => void;
  children: ReactNode;
  disabled?: boolean;
  /** A toggle: on or off. */
  pressed?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-4",
        pressed && "bg-muted text-foreground",
        className,
      )}
    >
      {children}
    </button>
  );
}

export function Notice({ tone = "muted", children }: { tone?: "muted" | "warn" | "error"; children: ReactNode }) {
  return (
    <p
      role={tone === "muted" ? undefined : "status"}
      className={cn(
        "rounded-md px-3 py-2 text-xs",
        tone === "warn" && "bg-amber-500/10 text-amber-800 dark:text-amber-200",
        tone === "error" && "bg-amber-500/10 text-amber-800 dark:text-amber-200",
        tone === "muted" && "text-muted-foreground",
      )}
    >
      {children}
    </p>
  );
}

/** A thrown step's message, as a person reads it. */
export const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err)).replace(/^step_run refused: /, "");

/** Text onto the clipboard. A framed page may be denied the clipboard API
 *  (its frame's `allow` decides), so a selected textarea and `copy` is the
 *  fallback, which a click allows. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    try {
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      area.remove();
    }
  }
}

/** Copies `text`; a check for a moment once it did. */
export function CopyButton({ text, label = "Copy", className }: { text: string; label?: string; className?: string }) {
  const [done, setDone] = useState(false);
  return (
    <IconButton
      label={done ? "Copied" : label}
      className={cn("size-6 [&_svg]:size-3.5", className)}
      onClick={() =>
        void copyText(text).then((ok) => {
          if (!ok) return;
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        })
      }
    >
      {done ? <Check /> : <Copy />}
    </IconButton>
  );
}

const TITLE_MAX = 200;

/** Enter or blur saves, Escape cancels, a blank title cancels. */
export function RenameInput({ initial, onDone }: { initial: string; onDone: (title: string | null) => void }) {
  const [value, setValue] = useState(initial);
  const done = useRef(false);
  const ref = useRef<HTMLInputElement>(null);
  // On the next frame: a menu that chose Rename is closing in this one.
  useEffect(() => {
    const f = requestAnimationFrame(() => {
      ref.current?.focus();
      ref.current?.select();
    });
    return () => cancelAnimationFrame(f);
  }, []);
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    const t = value.trim();
    onDone(save && t ? t.slice(0, TITLE_MAX) : null);
  };
  return (
    <input
      ref={ref}
      aria-label="Chat title"
      value={value}
      maxLength={TITLE_MAX}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          finish(true);
        } else if (e.key === "Escape") {
          e.preventDefault();
          finish(false);
        }
        e.stopPropagation();
      }}
      className="relative z-10 min-w-0 flex-1 rounded border bg-background px-1 text-base outline-none focus:ring-1 md:text-sm focus:ring-ring"
    />
  );
}

/** Where in the app around it the person is (`JamieEmbed`'s `place`). */
export function PlaceChip({ place, className }: { place: NonNullable<ReturnType<typeof placeOf>>; className?: string }) {
  return (
    <span title={place.line} data-testid="jamie-place" className={cn("inline-flex max-w-full items-center gap-1.5 rounded-full border bg-muted/60 px-2.5 py-0.5 text-xs text-muted-foreground", className)}>
      <MapPin className="size-3 shrink-0" />
      <span className="truncate font-medium text-foreground">{place.label}</span>
      {place.detail && <span className="truncate">· {place.detail}</span>}
    </span>
  );
}

/** Beside what the person decides in Jamie alone (`useOpenInJamie`). */
export function OpenInJamie({ onOpen }: { onOpen: () => void }) {
  return (
    <button type="button" onClick={onOpen} data-testid="open-in-jamie" className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-muted">
      <ExternalLink className="size-3" />
      Open in Jamie
    </button>
  );
}

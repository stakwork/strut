// A REQUIREMENTS card (plans/requirements-card.md): a job's `prd.json`
// already filled in with its suggestions — why, what it must do (each kept,
// ✕ drops it), the decisions as option tiles (the suggestion picked), each
// value a box already holding its default, what is left out for now — and
// one Go, which hands `onGo` the card as it stands as one message
// (`prdAnswers`), and "Open on the canvas" when the card names where
// (`canvas.link`, opened through the host). Closed, its title and a line of
// the answers. Nothing else is drawn: no counts, badges or help, the
// filled-in values say it all.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, ChevronRight, ListChecks, Loader2, Plus, X } from "lucide-react";
import { parsePrd, prdAnswers, prdStanding, useHost, type PrdPicks, type PrdStanding } from "@strut/kit";
import { cn } from "@/lib/utils";
import { errorText } from "../lib/format";

export interface PrdCardProps {
  /** The card: a `prd.json`'s text, or the value read from it. */
  prd: unknown;
  /** The card's version, the how-manieth its job delivered: `prd vN` in the message. */
  version?: number;
  /** Go: hands on the message the card sends. Resolves once sent; a throw
   *  is said under the button and Go is offered again. No Go without it. */
  onGo?: (message: string) => Promise<unknown> | unknown;
  /** Open at first (default true). */
  defaultOpen?: boolean;
  className?: string;
}

/** The closed card's line: what it must do, each pick's word or two, each value. */
function answersLine(s: PrdStanding): string {
  const kept = s.requirements.filter((r) => r.keep).length + s.added.filter((a) => a.keep).length;
  return [
    `${kept} ${kept === 1 ? "thing" : "things"} it must do`,
    ...s.decisions.map(({ option }) => option.short ?? option.text),
    ...s.questions.map(({ question, value }) => (question.unit ? `${value} ${question.unit}` : value)),
  ].join(" · ");
}

const Heading = ({ children }: { children: ReactNode }) => <h3 className="mb-1 text-xs font-semibold text-muted-foreground">{children}</h3>;

/** ✓ Keep and ✕ beside a requirement: one is always on. */
function KeepDrop({ keep, onKeep }: { keep: boolean; onKeep: (keep: boolean) => void }) {
  const mini = "rounded-md border px-1.5 py-px text-xs transition-colors";
  return (
    <span className="flex shrink-0 gap-1">
      <button type="button" aria-pressed={keep} onClick={() => onKeep(true)} className={cn(mini, keep ? "border-success/40 bg-success/10 text-success" : "bg-card text-muted-foreground hover:border-foreground/30")}>
        <Check className="mr-0.5 inline size-3 align-[-2px]" />
        Keep
      </button>
      <button type="button" aria-pressed={!keep} title="Drop" onClick={() => onKeep(false)} className={cn(mini, !keep ? "border-destructive/40 bg-destructive/10 text-destructive" : "bg-card text-muted-foreground hover:border-foreground/30")}>
        <X className="inline size-3 align-[-2px]" />
        <span className="sr-only">Drop</span>
      </button>
    </span>
  );
}

/** Click-to-edit text: renders inline text (button when editable), switches to an auto-sized textarea on click. */
function InlineText({
  value,
  onChange,
  disabled,
  label,
  className,
  testId,
}: {
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  label: string;
  className?: string;
  testId?: string;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const beforeRef = useRef(value);
  const areaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = areaRef.current;
    if (!editing || !el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [editing, draft]);

  const start = () => {
    if (disabled) return;
    beforeRef.current = value;
    setDraft(value);
    setEditing(true);
    requestAnimationFrame(() => {
      const el = areaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  };

  const commit = () => {
    const next = draft.trim() || beforeRef.current;
    onChange(next);
    setEditing(false);
  };

  const cancel = () => {
    onChange(beforeRef.current);
    setEditing(false);
  };

  if (editing) {
    return (
      <textarea
        ref={areaRef}
        rows={1}
        aria-label={label}
        data-testid={testId}
        value={draft}
        onChange={(e) => {
          const next = e.target.value;
          setDraft(next);
          if (next.trim()) onChange(next);
        }}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            commit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            cancel();
          }
        }}
        className="block min-w-0 flex-1 resize-none overflow-hidden rounded-md border border-primary bg-card px-1.5 py-0.5 text-sm text-foreground outline-none ring-2 ring-ring"
      />
    );
  }

  if (disabled) {
    return (
      <span className={cn("min-w-0 flex-1 whitespace-pre-wrap text-sm", className)} data-testid={testId}>
        {value}
      </span>
    );
  }

  return (
    <button
      type="button"
      onClick={start}
      title="Click to edit"
      data-testid={testId}
      className={cn("min-w-0 flex-1 cursor-text text-left whitespace-pre-wrap text-sm", className)}
    >
      {value}
    </button>
  );
}

function Requirement({
  text,
  keep,
  disabled,
  onKeep,
  onEdit,
}: {
  text: string;
  keep: boolean;
  disabled?: boolean;
  onKeep: (keep: boolean) => void;
  onEdit: (text: string) => void;
}) {
  return (
    <div className="flex items-start gap-2 rounded-md px-1.5 py-1 hover:bg-muted" data-testid="prd-requirement" data-state={keep ? "keep" : "drop"}>
      <InlineText
        value={text}
        onChange={onEdit}
        disabled={disabled}
        label="Edit requirement"
        testId="prd-requirement-text"
        className={cn(!keep && "text-muted-foreground line-through")}
      />
      <KeepDrop keep={keep} onKeep={onKeep} />
    </div>
  );
}

export function PrdCard({ prd: value, version = 1, onGo, defaultOpen = true, className }: PrdCardProps) {
  const host = useHost();
  const read = parsePrd(value);
  const [open, setOpen] = useState(defaultOpen);
  const [picks, setPicks] = useState<PrdPicks>({});
  const [adding, setAdding] = useState("");
  const [sent, setSent] = useState<{ state: "idle" | "busy" | "sent" } | { state: "failed"; error: string }>({ state: "idle" });
  if (!read.ok) {
    return (
      <div className={cn("rounded-lg border bg-card px-3 py-2 text-sm text-card-foreground", className)} data-testid="prd-card" data-state="unreadable">
        <p>This requirements card could not be read.</p>
        <ul className="mt-1 list-disc pl-5 text-xs text-muted-foreground">
          {read.problems.slice(0, 6).map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      </div>
    );
  }
  const prd = read.prd;
  // A line typed in Add and not yet entered is on the card too.
  const withAdding: PrdPicks = adding.trim() ? { ...picks, added: [...(picks.added ?? []), { text: adding, keep: true }] } : picks;
  const standing = prdStanding(prd, withAdding);
  const shown = prdStanding(prd, picks);
  const set = (patch: (p: PrdPicks) => PrdPicks) => setPicks((p) => patch(p));
  const add = () => {
    if (!adding.trim()) return;
    set((p) => ({ ...p, added: [...(p.added ?? []), { text: adding.trim(), keep: true }] }));
    setAdding("");
  };
  const done = sent.state === "sent";
  const locked = done || sent.state === "busy";
  const link = prd.canvas?.link;
  const go = async () => {
    if (!onGo) return;
    setSent({ state: "busy" });
    try {
      await onGo(prdAnswers(prd, withAdding, version));
      if (adding.trim()) add();
      setSent({ state: "sent" });
      setOpen(false);
    } catch (err) {
      setSent({ state: "failed", error: errorText(err) });
    }
  };

  return (
    <div className={cn("overflow-hidden rounded-lg border bg-card text-card-foreground", className)} data-testid="prd-card" data-state={done ? "sent" : "open"}>
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left transition-colors hover:bg-muted">
        <span className="grid size-7 shrink-0 place-items-center rounded-md bg-primary/10 text-primary">
          <ListChecks className="size-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold">{prd.title}</span>
          {!open && <span className="block truncate text-xs text-muted-foreground" data-testid="prd-line">{answersLine(standing)}</span>}
        </span>
        <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
          Requirements
          {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        </span>
      </button>

      {open && (
        <>
          <div className="flex flex-col gap-4 border-t px-3 py-3">
            <InlineText
              value={shown.why}
              onChange={(why) => set((p) => ({ ...p, why }))}
              disabled={locked}
              label="Edit brief"
              testId="prd-why"
              className="-mx-1.5 rounded-md px-1.5 py-1 transition-colors hover:bg-muted"
            />

            <div>
              <Heading>What it must do</Heading>
              {shown.requirements.map((r) => (
                <Requirement
                  key={r.id}
                  text={r.text}
                  keep={r.keep}
                  disabled={locked}
                  onKeep={(keep) => set((p) => ({ ...p, keep: { ...p.keep, [r.id]: keep } }))}
                  onEdit={(text) => set((p) => ({ ...p, edited: { ...p.edited, [r.id]: text } }))}
                />
              ))}
              {(picks.added ?? []).map((a, i) =>
                a.text.trim() ? (
                  <Requirement
                    key={`added-${i}`}
                    text={a.text}
                    keep={a.keep}
                    disabled={locked}
                    onKeep={(keep) => set((p) => ({ ...p, added: (p.added ?? []).map((x, j) => (j === i ? { ...x, keep } : x)) }))}
                    onEdit={(text) => set((p) => ({ ...p, added: (p.added ?? []).map((x, j) => (j === i ? { ...x, text } : x)) }))}
                  />
                ) : null,
              )}
              <div className="flex items-center gap-2 px-1.5 py-1 text-muted-foreground">
                <Plus className="size-3.5 shrink-0" />
                <input
                  value={adding}
                  onChange={(e) => setAdding(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      add();
                    }
                  }}
                  placeholder="Add"
                  aria-label="Add a requirement"
                  className="min-w-0 flex-1 border-0 border-b border-dashed border-border bg-transparent py-0.5 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-primary"
                />
              </div>
            </div>

            {(prd.decisions.length > 0 || prd.questions.length > 0) && (
              <div className="flex flex-col gap-3.5">
                {shown.decisions.map(({ decision, option: picked }) => (
                  <div key={decision.id} data-testid="prd-decision" data-id={decision.id}>
                    <div className="mb-1.5 flex items-baseline gap-2 text-sm font-semibold">
                      <span className="min-w-0 flex-1">{decision.question}</span>
                      {!decision.reversible && <span className="shrink-0 text-xs font-medium text-warning">hard to change later</span>}
                    </div>
                    <div className="grid grid-cols-[repeat(auto-fit,minmax(150px,1fr))] gap-2">
                      {decision.options.map((o) => {
                        const on = o.id === picked.id;
                        return (
                          <button
                            key={o.id}
                            type="button"
                            aria-pressed={on}
                            onClick={() => set((p) => ({ ...p, chosen: { ...p.chosen, [decision.id]: o.id } }))}
                            className={cn("rounded-lg border bg-card px-2.5 py-2 text-left transition-colors", on ? "border-primary ring-2 ring-ring" : "hover:border-foreground/30")}
                          >
                            <span className="flex items-center gap-1.5 text-sm font-semibold">
                              <span className={cn("grid size-3 shrink-0 place-items-center rounded-full border-[1.5px]", on ? "border-primary" : "border-muted-foreground/60")}>
                                {on && <span className="size-1.5 rounded-full bg-primary" />}
                              </span>
                              {o.text}
                            </span>
                            {(o.pros.length > 0 || o.cons.length > 0) && (
                              <ul className="mt-1 ml-[18px] text-xs text-muted-foreground">
                                {o.pros.map((t) => (
                                  <li key={`+${t}`} className="flex gap-1">
                                    <span className="font-bold text-success">+</span>
                                    {t}
                                  </li>
                                ))}
                                {o.cons.map((t) => (
                                  <li key={`-${t}`} className="flex gap-1">
                                    <span className="font-bold text-destructive">−</span>
                                    {t}
                                  </li>
                                ))}
                              </ul>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
                {shown.questions.map(({ question: q }) => {
                  const box = `prd-${q.id}`;
                  return (
                    <div key={q.id} className="flex items-center gap-2.5" data-testid="prd-question" data-id={q.id}>
                      <label htmlFor={box} className="min-w-0 flex-1 text-sm font-semibold">
                        {q.text}
                      </label>
                      <input
                        id={box}
                        type={q.type === "number" ? "number" : "text"}
                        value={picks.values?.[q.id] ?? q.answer ?? q.default}
                        onChange={(e) => set((p) => ({ ...p, values: { ...p.values, [q.id]: e.target.value } }))}
                        className={cn(
                          "rounded-md border bg-card px-2 py-1 text-sm outline-none focus:border-primary focus:ring-2 focus:ring-ring",
                          q.type === "number" ? "w-16 text-right" : "w-44",
                        )}
                      />
                      {q.unit && <span className="text-sm">{q.unit}</span>}
                    </div>
                  );
                })}
              </div>
            )}

            {prd.out.length > 0 && (
              <div>
                <Heading>Not now</Heading>
                <p className="text-sm text-muted-foreground">{prd.out.join(" · ")}</p>
              </div>
            )}
          </div>

          {(onGo || link) && (
            <div className="flex items-center justify-end gap-3 border-t px-3 py-2.5">
              {link && (
                <button type="button" onClick={() => void host.openLink(link)} className="mr-auto shrink-0 text-xs text-muted-foreground hover:text-foreground hover:underline" data-testid="prd-canvas">
                  Open on the canvas
                </button>
              )}
              {sent.state === "failed" && <span className="min-w-0 flex-1 text-xs text-destructive">{sent.error}</span>}
              {onGo && (
                <button
                  type="button"
                  disabled={sent.state === "busy" || done}
                  onClick={() => void go()}
                  className="inline-flex items-center gap-1.5 rounded-md border border-primary bg-primary px-5 py-1.5 text-sm font-semibold text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-55"
                >
                  {sent.state === "busy" && <Loader2 className="size-3.5 animate-spin" />}
                  {done ? "Sent" : "Go"}
                </button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

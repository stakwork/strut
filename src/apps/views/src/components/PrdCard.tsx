// A REQUIREMENTS card (plans/requirements-card.md): a job's `prd.json`
// already filled in with its suggestions — why, what it must do (each kept,
// ✕ drops it), the decisions as option tiles (the suggestion picked), each
// value a box already holding its default, what is left out for now — and
// one Go, which hands `onGo` the card as it stands as one message
// (`prdAnswers`), and "Open on the canvas" when the card names where
// (`canvas.link`, opened through the host). Closed, its title and a line of
// the answers. Nothing else is drawn: no counts, badges or help, the
// filled-in values say it all. The file is read as the card it means
// (`parsePrd`), however many options it gives; one that is no card at all is
// drawn as its words.
//
// Open, it is short whatever the job wrote: the why is two lines until it is
// tapped, the requirements are the first five with the rest behind "Show
// all", and an option is its name, the pros and cons drawn for the picked one
// alone (picking another shows that one's). Everything is a tap away, and Go
// sends the same message either way.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, ChevronRight, ListChecks, Loader2, Plus, X } from "lucide-react";
import { nextPrdOptionId, parsePrd, prdAnswers, prdSettled, prdStanding, useHost, type Prd, type PrdDecision, type PrdOption, type PrdPicks, type PrdStanding } from "@strut/kit";
import { cn } from "@/lib/utils";
import { errorText } from "../lib/format";

export interface PrdOptionPoints {
  pros: string[];
  cons: string[];
  short?: string;
}

export interface PrdCardProps {
  /** The card: a `prd.json`'s text, or the value read from it. */
  prd: unknown;
  /** The card's version, the how-manieth its job delivered: `prd vN` in the message. */
  version?: number;
  /** Go: hands on the message the card sends. Resolves once sent; a throw
   *  is said under the button and Go is offered again. No Go without it. */
  onGo?: (message: string) => Promise<unknown> | unknown;
  /** Generate pros and cons for a choice the person added to a decision. */
  onAnalyzeOption?: (args: { prd: Prd; decision: PrdDecision; option: string }) => Promise<PrdOptionPoints>;
  /** Already answered (e.g. the job has taken a turn since delivering this
   *  card): starts closed, and Go is disabled as "Sent". */
  answered?: boolean;
  /** Open at first (default true, unless `answered` is true). */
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

/** Requirements drawn before the rest fold behind "Show all" (Plan asks a job for around five). */
const FOLD = 5;

const Heading = ({ children }: { children: ReactNode }) => <h3 className="mb-1 text-xs font-semibold text-muted-foreground">{children}</h3>;

/** ✓ Keep and ✕ beside a requirement: one is always on. */
function KeepDrop({ keep, onKeep, disabled }: { keep: boolean; onKeep: (keep: boolean) => void; disabled?: boolean }) {
  const mini = "rounded-md border px-1.5 py-px text-xs transition-colors disabled:cursor-default disabled:opacity-60";
  return (
    <span className="flex shrink-0 gap-1">
      <button type="button" disabled={disabled} aria-pressed={keep} onClick={() => onKeep(true)} className={cn(mini, keep ? "border-success/40 bg-success/10 text-success" : "bg-card text-muted-foreground enabled:hover:border-foreground/30")}>
        <Check className="mr-0.5 inline size-3 align-[-2px]" />
        Keep
      </button>
      <button type="button" disabled={disabled} aria-pressed={!keep} title="Drop" onClick={() => onKeep(false)} className={cn(mini, !keep ? "border-warning/40 bg-warning/10 text-warning" : "bg-card text-muted-foreground enabled:hover:border-foreground/30")}>
        <X className="inline size-3 align-[-2px]" />
        <span className="sr-only">Drop</span>
      </button>
    </span>
  );
}

function Requirement({ text, keep, onKeep, disabled }: { text: string; keep: boolean; onKeep: (keep: boolean) => void; disabled?: boolean }) {
  return (
    <div className={cn("flex items-start gap-2 rounded-md px-1.5 py-1", !disabled && "hover:bg-muted")} data-testid="prd-requirement" data-state={keep ? "keep" : "drop"}>
      <span className={cn("min-w-0 flex-1 text-sm", !keep && "text-muted-foreground line-through")}>{text}</span>
      <KeepDrop keep={keep} onKeep={onKeep} disabled={disabled} />
    </div>
  );
}

export function PrdCard({ prd: value, version = 1, onGo, onAnalyzeOption, answered = false, defaultOpen = true, className }: PrdCardProps) {
  const host = useHost();
  const read = parsePrd(value);
  // A version that asks nothing more (every answer in the file) is answered too.
  const closed = answered || (read.ok && prdSettled(read.prd));
  const [open, setOpen] = useState(defaultOpen && !closed);
  useEffect(() => {
    if (closed) setOpen(false);
  }, [closed]);
  const [picks, setPicks] = useState<PrdPicks>({});
  const [adding, setAdding] = useState("");
  const [addingChoice, setAddingChoice] = useState<Record<string, string>>({});
  const [pointState, setPointState] = useState<Record<string, { state: "loading" } | { state: "error"; error: string }>>({});
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // What the person unfolded: the whole why, every requirement.
  const [whole, setWhole] = useState({ why: false, requirements: false });
  const [sent, setSent] = useState<{ state: "idle" | "busy" | "sent" } | { state: "failed"; error: string }>({ state: "idle" });
  if (!read.ok) {
    // Not a card to lay out: the file's words as written, so nothing the job said is lost.
    const written = typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "");
    return (
      <div className={cn("overflow-hidden rounded-lg border bg-card text-card-foreground", className)} data-testid="prd-card" data-state="unreadable">
        <div className="flex items-center gap-2.5 px-3 py-2.5">
          <span className="grid size-7 shrink-0 place-items-center rounded-md bg-primary/10 text-primary">
            <ListChecks className="size-4" />
          </span>
          <span className="text-sm font-semibold">Requirements</span>
        </div>
        {written.trim() && <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words border-t px-3 py-3 font-sans text-sm">{written}</pre>}
      </div>
    );
  }
  const prd = read.prd;
  const shown = prdStanding(prd, picks);
  // Any line typed in Add (requirement or decision choice) and not yet entered is on the card too.
  const pendingChoices = shown.decisions.flatMap(({ decision }) => {
    const draft = (addingChoice[decision.id] ?? "").trim();
    if (!draft) return [];
    const id = nextPrdOptionId(decision.options);
    return [{ decisionId: decision.id, option: { id, text: draft, pros: [], cons: [] } as PrdOption }];
  });
  const withAdding: PrdPicks = {
    ...picks,
    ...(adding.trim() ? { added: [...(picks.added ?? []), { text: adding, keep: true }] } : {}),
    ...(pendingChoices.length
      ? {
          addedOptions: {
            ...picks.addedOptions,
            ...Object.fromEntries(pendingChoices.map(({ decisionId, option }) => [decisionId, [...(picks.addedOptions?.[decisionId] ?? []), option]])),
          },
          chosen: {
            ...picks.chosen,
            ...Object.fromEntries(pendingChoices.map(({ decisionId, option }) => [decisionId, option.id])),
          },
        }
      : {}),
  };
  const standing = prdStanding(prd, withAdding);
  const done = closed || sent.state === "sent";
  const locked = done || sent.state === "busy";
  const set = (patch: (p: PrdPicks) => PrdPicks) => {
    if (locked) return;
    setPicks((p) => patch(p));
  };
  const add = () => {
    if (locked || !adding.trim()) return;
    setPicks((p) => ({ ...p, added: [...(p.added ?? []), { text: adding.trim(), keep: true }] }));
    setAdding("");
  };
  const closeAddChoice = (decisionId: string) => {
    setAddingChoice((c) => {
      if (!(decisionId in c)) return c;
      const next = { ...c };
      delete next[decisionId];
      return next;
    });
  };
  const analyzeOption = async (decision: PrdDecision, option: PrdOption) => {
    if (!onAnalyzeOption) return;
    const key = `${decision.id}:${option.id}`;
    setPointState((s) => ({ ...s, [key]: { state: "loading" } }));
    try {
      const result = await onAnalyzeOption({ prd, decision, option: option.text });
      if (!mounted.current) return;
      const pros = result.pros.map((t) => t.trim()).filter(Boolean);
      const cons = result.cons.map((t) => t.trim()).filter(Boolean);
      const short = result.short?.trim();
      setPicks((p) => ({
        ...p,
        addedOptions: {
          ...p.addedOptions,
          [decision.id]: (p.addedOptions?.[decision.id] ?? []).map((o) =>
            o.id === option.id ? { ...o, pros, cons, ...(short ? { short } : {}) } : o,
          ),
        },
      }));
      setPointState((s) => {
        const next = { ...s };
        delete next[key];
        return next;
      });
    } catch (err) {
      if (!mounted.current) return;
      setPointState((s) => ({ ...s, [key]: { state: "error", error: errorText(err) } }));
    }
  };
  const addChoice = (decision: PrdDecision) => {
    const trimmed = (addingChoice[decision.id] ?? "").trim();
    if (locked || !trimmed) return;
    const id = nextPrdOptionId(decision.options);
    const option: PrdOption = { id, text: trimmed, pros: [], cons: [] };
    setPicks((p) => ({
      ...p,
      addedOptions: {
        ...p.addedOptions,
        [decision.id]: [...(p.addedOptions?.[decision.id] ?? []), option],
      },
      chosen: { ...p.chosen, [decision.id]: id },
    }));
    closeAddChoice(decision.id);
    if (onAnalyzeOption) void analyzeOption(decision, option);
  };
  const link = prd.canvas?.link;
  // Folding is for a long list: one line behind a button its own height saves nothing.
  const folded = !whole.requirements && shown.requirements.length > FOLD + 1;
  const go = async () => {
    if (!onGo || locked) return;
    setSent({ state: "busy" });
    try {
      await onGo(prdAnswers(prd, withAdding, version));
      if (adding.trim() || pendingChoices.length) {
        setPicks(withAdding);
        setAdding("");
        setAddingChoice({});
      }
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
            {prd.why && (
              <button type="button" onClick={() => setWhole((w) => ({ ...w, why: !w.why }))} aria-expanded={whole.why} className="text-left" data-testid="prd-why">
                <span className={cn("text-sm", !whole.why && "line-clamp-2")}>{prd.why}</span>
              </button>
            )}

            <div>
              <Heading>What it must do</Heading>
              {shown.requirements.slice(0, folded ? FOLD : undefined).map((r) => (
                <Requirement key={r.id} text={r.text} keep={r.keep} disabled={locked} onKeep={(keep) => set((p) => ({ ...p, keep: { ...p.keep, [r.id]: keep } }))} />
              ))}
              {folded && (
                <button type="button" onClick={() => setWhole((w) => ({ ...w, requirements: true }))} className="px-1.5 py-1 text-xs text-muted-foreground hover:text-foreground hover:underline" data-testid="prd-more">
                  Show all {shown.requirements.length}
                </button>
              )}
              {(picks.added ?? []).map((a, i) =>
                a.text.trim() ? (
                  <Requirement
                    key={`added-${i}`}
                    text={a.text}
                    keep={a.keep}
                    disabled={locked}
                    onKeep={(keep) => set((p) => ({ ...p, added: (p.added ?? []).map((x, j) => (j === i ? { ...x, keep } : x)) }))}
                  />
                ) : null,
              )}
              <div className="flex items-center gap-2 px-1.5 py-1 text-muted-foreground">
                <Plus className="size-3.5 shrink-0" />
                <input
                  value={adding}
                  disabled={locked}
                  onChange={(e) => setAdding(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      add();
                    }
                  }}
                  placeholder="Add"
                  aria-label="Add a requirement"
                  className="min-w-0 flex-1 border-0 border-b border-dashed border-border bg-transparent py-0.5 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-primary disabled:cursor-not-allowed disabled:opacity-60"
                />
              </div>
            </div>

            {(prd.decisions.length > 0 || prd.questions.length > 0) && (
              <div className="flex flex-col gap-3.5">
                {shown.decisions.map(({ decision, option: picked }) => {
                  const pickedStatus = pointState[`${decision.id}:${picked.id}`];
                  const isAdding = decision.id in addingChoice;
                  const draft = addingChoice[decision.id] ?? "";
                  return (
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
                              disabled={locked}
                              aria-pressed={on}
                              onClick={() => set((p) => ({ ...p, chosen: { ...p.chosen, [decision.id]: o.id } }))}
                              className={cn(
                                "rounded-lg border bg-card px-2.5 py-1.5 text-left transition-colors disabled:cursor-default",
                                on ? "border-primary ring-2 ring-ring" : "enabled:hover:border-foreground/30 disabled:opacity-60",
                              )}
                            >
                              <span className="flex items-center gap-1.5 text-sm font-semibold">
                                <span className={cn("grid size-3 shrink-0 place-items-center rounded-full border-[1.5px]", on ? "border-primary" : "border-muted-foreground/60")}>
                                  {on && <span className="size-1.5 rounded-full bg-primary" />}
                                </span>
                                {o.text}
                              </span>
                            </button>
                          );
                        })}
                        {!locked &&
                          (isAdding ? (
                            <div className="flex items-center gap-1.5 rounded-lg border border-primary bg-card px-2.5 py-1.5 ring-2 ring-ring" data-testid="prd-add-choice-form">
                              <input
                                autoFocus
                                value={draft}
                                onChange={(e) => setAddingChoice((c) => ({ ...c, [decision.id]: e.target.value }))}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") {
                                    e.preventDefault();
                                    addChoice(decision);
                                  } else if (e.key === "Escape") {
                                    e.preventDefault();
                                    closeAddChoice(decision.id);
                                  }
                                }}
                                placeholder="New choice…"
                                aria-label={`Add a choice for ${decision.question}`}
                                className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
                              />
                              <button
                                type="button"
                                disabled={!draft.trim()}
                                onClick={() => addChoice(decision)}
                                aria-label="Confirm choice"
                                className="rounded-md bg-primary px-1.5 py-0.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40"
                              >
                                Add
                              </button>
                              <button
                                type="button"
                                onClick={() => closeAddChoice(decision.id)}
                                title="Cancel"
                                aria-label="Cancel adding choice"
                                className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                              >
                                <X className="size-3.5" />
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setAddingChoice((c) => ({ ...c, [decision.id]: "" }))}
                              data-testid="prd-add-choice"
                              className="flex items-center gap-1.5 rounded-lg border border-dashed bg-card px-2.5 py-1.5 text-left text-sm font-medium text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground"
                            >
                              <Plus className="size-3.5 shrink-0" />
                              Add
                            </button>
                          ))}
                      </div>
                      {pickedStatus?.state === "loading" ? (
                        <div className="mt-1.5 flex items-center gap-1.5 px-0.5 text-xs text-muted-foreground" data-testid="prd-points-loading">
                          <Loader2 className="size-3 animate-spin" />
                          Generating pros &amp; cons…
                        </div>
                      ) : pickedStatus?.state === "error" ? (
                        <div className="mt-1.5 flex items-center gap-2 px-0.5 text-xs text-warning" data-testid="prd-points-error">
                          <span>Could not generate pros &amp; cons ({pickedStatus.error}).</span>
                          {onAnalyzeOption && !locked && (
                            <button type="button" onClick={() => void analyzeOption(decision, picked)} className="font-medium underline hover:no-underline">
                              Retry
                            </button>
                          )}
                        </div>
                      ) : (
                        (picked.pros.length > 0 || picked.cons.length > 0) && (
                          <ul className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 px-0.5 text-xs text-muted-foreground" data-testid="prd-points">
                            {picked.pros.map((t) => (
                              <li key={`+${t}`} className="flex gap-1">
                                <span className="font-bold text-success">+</span>
                                {t}
                              </li>
                            ))}
                            {picked.cons.map((t) => (
                              <li key={`-${t}`} className="flex gap-1">
                                <span className="font-bold text-warning">−</span>
                                {t}
                              </li>
                            ))}
                          </ul>
                        )
                      )}
                    </div>
                  );
                })}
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
                        disabled={locked}
                        value={picks.values?.[q.id] ?? q.answer ?? q.default}
                        onChange={(e) => set((p) => ({ ...p, values: { ...p.values, [q.id]: e.target.value } }))}
                        className={cn(
                          "rounded-md border bg-card px-2 py-1 text-sm outline-none focus:border-primary focus:ring-2 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-70",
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
              {sent.state === "failed" && <span className="min-w-0 flex-1 text-xs text-warning">{sent.error}</span>}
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

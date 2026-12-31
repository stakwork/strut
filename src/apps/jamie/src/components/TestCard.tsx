// A test of a change to a page (knowledge/test), the card a `Testing a Page
// Change` job hands over (`{ kind: "test", test, concept }`): read live
// from what was judged (knowledge/test-result), so the numbers a person
// decides on are the ones on file, never a model's retelling. Its HEADLINE
// says what moved ("Better on 1 of 3 rules, none worse") and how often the
// rules held on each side, every verdict pooled ("78% → 90%"); the rest is
// folded until asked for. The rules: one row per check, how often it held
// without the change and with it, and "Better" or "Worse" only when the
// difference is more than chance; a row opens on each run's verdict and
// the judge's line. The wording: the page's text with the change, the
// lines it changed marked (the kit's lineDiff). Use this wording and Run
// more are the job's next turn, the person's words as its prompt, naming
// this conversation so its end wakes it (as the Requirements card's Go does).
import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, Check, ChevronDown, ChevronRight, Loader2, X } from "lucide-react";
import { foldDiffLines, lineDiff, useStrutClient } from "@strut/kit";
import { cn } from "@/lib/utils";
import { modelParams, sendRefusal } from "../lib/chat";
import { SHIFT_WORDS, headlineOf, shareText, shiftOf, testTotals, type CheckResult, type Headline, type Shift, type SideResult, type TestResult } from "../lib/test-result";
import { jobViewQuery, useModelPick } from "../hooks";
import { useReadOnly } from "../viewer";
import { PILL } from "./ClaimsPanel";
import { Notice, errorText } from "./bits";

/** How often the card reads a test again while its runs go. */
const RUNNING_MS = 15_000;

const SHIFT_PILL: Record<Shift, string> = { better: PILL.supported, worse: PILL.refuted, unclear: PILL.unknown, unjudged: PILL.unknown };

/** The headline's colour: a gain, a loss, or neither. */
const TONE: Record<Headline["tone"], string> = {
  better: "text-emerald-700 dark:text-emerald-300",
  worse: "text-amber-700 dark:text-amber-300",
  neutral: "text-foreground",
};

const SHIFT_HINT: Record<Shift, string> = {
  better: "Held more often with the change, by more than chance would explain.",
  worse: "Held less often with the change, by more than chance would explain.",
  unclear: "The two sides are within what chance would explain at this many runs.",
  unjudged: "One side has no judged run yet.",
};

export function TestCard({ test, concept, job, conversation }: { test: string; concept: string; job?: string; conversation?: string }) {
  const client = useStrutClient();
  const [rules, setRules] = useState(false);
  const [wording, setWording] = useState(false);
  const q = useQuery({
    queryKey: ["assistant", "test", concept, test],
    staleTime: 10_000,
    queryFn: () => client.run<TestResult>("knowledge/test-result", { concept, test, detail: true }),
    refetchInterval: (query) => (query.state.data && !query.state.data.settled ? RUNNING_MS : false),
  });
  if (q.isPending) return <p className="text-xs text-muted-foreground">Reading…</p>;
  if (q.isError) return <Notice tone="error">{errorText(q.error)}</Notice>;
  const r = q.data;
  if (r.error) return <Notice tone="muted">{r.error}</Notice>;
  const checks = r.checks ?? [];
  if (!checks.length) return <Notice tone="muted">This page has no checks to judge the change by.</Notice>;
  const totals = testTotals(r);
  const head = headlineOf(checks);
  const toggle = "inline-flex items-center gap-0.5 hover:text-foreground hover:underline";
  return (
    <div className="space-y-3" data-testid="test-card" data-settled={r.settled ? "yes" : "no"}>
      <div className="flex items-start justify-between gap-4" data-testid="test-headline" data-tone={head.tone}>
        <div className="min-w-0 space-y-0.5">
          <p className={cn("text-base font-semibold leading-snug", r.settled ? TONE[head.tone] : "text-foreground")}>
            {r.settled ? (
              head.words
            ) : (
              <span className="inline-flex items-center gap-1.5">
                <Loader2 className="size-4 animate-spin" />
                Running · {r.running?.done ?? 0} of {r.running?.total ?? 0} judged
              </span>
            )}
          </p>
          <p className="text-xs text-muted-foreground">
            {r.settled ? `${totals.runs} ${totals.runs === 1 ? "run" : "runs"} · $${totals.costUsd.toFixed(2)}` : `So far: ${head.words.toLowerCase()}`}
          </p>
        </div>
        <div className="shrink-0 text-right" title="How often the rules held across every run, without the change and with it">
          <p className="text-lg font-semibold tabular-nums leading-snug">
            <span className="text-muted-foreground">{shareText(head.before)}</span>
            <ArrowRight className="mx-1 inline size-4 align-[-2px] text-muted-foreground" />
            <span className={TONE[head.tone]}>{shareText(head.after)}</span>
          </p>
          <p className="text-[11px] text-muted-foreground">rules held</p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <button type="button" onClick={() => setRules(!rules)} aria-expanded={rules} className={toggle} data-testid="test-rules-toggle">
          {rules ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
          {checks.length === 1 ? "The rule" : `The ${checks.length} rules`}
        </button>
        {r.wording && (
          <button type="button" onClick={() => setWording(!wording)} aria-expanded={wording} className={toggle} data-testid="test-wording-toggle">
            {wording ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
            The wording
          </button>
        )}
      </div>
      {rules && (
        <ul className="divide-y rounded-md border" data-testid="test-checks">
          {checks.map((c) => (
            <CheckRow key={c.claim} check={c} />
          ))}
        </ul>
      )}
      {wording && r.wording && <WordingDiff before={r.wording.before} after={r.wording.after} />}
      {r.problem && <p className="text-xs text-muted-foreground">{r.problem}</p>}
      {r.settled && job && <Actions test={test} concept={concept} job={job} inUse={!!r.inUse} {...(conversation ? { conversation } : {})} />}
    </div>
  );
}

/** One check: its two sides, and what they say; open, each run's verdict. */
function CheckRow({ check }: { check: CheckResult }) {
  const [open, setOpen] = useState(false);
  const shift = shiftOf(check);
  return (
    <li className="px-3 py-2" data-testid="test-check" data-shift={shift}>
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="flex w-full items-start gap-3 text-left">
        <span className="min-w-0 flex-1 text-sm">{check.text}</span>
        <span className="flex shrink-0 items-center gap-1.5 pt-0.5">
          <Side side={check.before} />
          <ArrowRight className="size-3 text-muted-foreground" />
          <Side side={check.after} />
        </span>
        <span title={SHIFT_HINT[shift]} className={cn("shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ring-1 ring-inset", SHIFT_PILL[shift])}>
          {SHIFT_WORDS[shift]}
        </span>
      </button>
      {open && (
        <div className="mt-2 grid gap-3 sm:grid-cols-2" data-testid="test-runs">
          <Runs label="Without the change" side={check.before} />
          <Runs label="With the change" side={check.after} />
        </div>
      )}
    </li>
  );
}

/** "7 of 12", over a bar of the share that held. */
function Side({ side }: { side: SideResult }) {
  const share = side.of ? side.held / side.of : 0;
  return (
    <span className="flex w-14 flex-col items-end gap-0.5 text-xs tabular-nums">
      <span>
        {side.held} of {side.of}
      </span>
      <span className="h-1 w-full overflow-hidden rounded-full bg-muted">
        <span className="block h-full rounded-full bg-foreground/60" style={{ width: `${Math.round(share * 100)}%` }} />
      </span>
    </span>
  );
}

function Runs({ label, side }: { label: string; side: SideResult }) {
  return (
    <div className="min-w-0 space-y-1">
      <p className="text-[11px] font-medium text-muted-foreground">{label}</p>
      {side.runs?.length ? (
        <ul className="space-y-1">
          {side.runs.map((run) => (
            <li key={run.run} className="flex items-start gap-1.5 text-xs">
              {run.held ? <Check className="mt-0.5 size-3 shrink-0 text-emerald-600" /> : <X className="mt-0.5 size-3 shrink-0 text-amber-600" />}
              <span className="min-w-0 text-muted-foreground">{run.reason ?? (run.held ? "Held." : "Did not hold.")}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">No judged run yet.</p>
      )}
    </div>
  );
}

/** The job's next turn, with the person's words: take the wording, or run more. */
function Actions({ test, concept, job, inUse, conversation }: { test: string; concept: string; job: string; inUse: boolean; conversation?: string }) {
  const client = useStrutClient();
  const readOnly = useReadOnly();
  const { sent: model } = useModelPick();
  const jobView = useQuery({ ...jobViewQuery(client, job), staleTime: 10_000 });
  const [sent, setSent] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (readOnly) return null;
  const send = async (what: string, prompt: string) => {
    setBusy(true);
    setError(null);
    try {
      await client.run("run/launch", {
        workflow: jobView.data?.workflow ?? "job",
        job,
        input: { prompt },
        ...modelParams(model),
        // Its end wakes this conversation (plans/jamie-app.md §2.2).
        ...(conversation ? { conversation } : {}),
      });
      setSent(what);
    } catch (err) {
      const r = sendRefusal(errorText(err));
      setError(r.kind === "busy" ? "The job is still working — try again in a minute." : r.text);
    } finally {
      setBusy(false);
    }
  };
  if (sent) return <p className="text-xs text-muted-foreground" data-testid="test-sent">{sent}</p>;
  const button = "inline-flex items-center rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50";
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap gap-2">
        {/* Changes already made are in use: there is nothing to take. */}
        {!inUse && (
          <button type="button" disabled={busy} className={button} data-testid="test-use" onClick={() => void send("Asked the job to propose this wording.", `Use the wording this test tried (test ${test} on ${concept}): propose it, with the test's numbers beside it.`)}>
            Use this wording
          </button>
        )}
        <button type="button" disabled={busy} className={button} data-testid="test-more" onClick={() => void send("Asked the job to run more.", `Run test ${test} on ${concept} again with more runs, within the budget left, and say what changed.`)}>
          Run more
        </button>
      </div>
      {error && <p className="text-xs text-amber-700 dark:text-amber-300">{error}</p>}
    </div>
  );
}

/** The page's text with the change: the lines it changed, with three
 *  around each, the rest folded until asked for. */
function WordingDiff({ before, after }: { before?: string; after?: string }) {
  const [all, setAll] = useState(false);
  const lines = useMemo(() => lineDiff(before, after), [before, after]);
  const shown = all ? lines : foldDiffLines(lines, 3);
  if (!lines.some((l) => l.op !== "same")) return <p className="text-xs text-muted-foreground">The two wordings are the same.</p>;
  return (
    <div className="max-h-[50vh] overflow-auto rounded-md border font-mono text-xs" data-testid="test-wording">
      {shown.map((l, i) =>
        l.op === "gap" ? (
          <button key={i} type="button" onClick={() => setAll(true)} className="block w-full bg-muted/40 px-2 py-0.5 text-left text-muted-foreground hover:bg-muted">
            ⋯ {l.count} unchanged line{l.count === 1 ? "" : "s"}
          </button>
        ) : (
          <div key={i} className={cn("grid grid-cols-[1rem_minmax(0,1fr)]", l.op === "add" && "bg-success/15", l.op === "del" && "bg-warning/10")}>
            <span className="select-none text-center text-muted-foreground">{l.op === "add" ? "+" : l.op === "del" ? "−" : ""}</span>
            <span className="whitespace-pre-wrap break-words pr-2">{l.text || " "}</span>
          </div>
        ),
      )}
    </div>
  );
}

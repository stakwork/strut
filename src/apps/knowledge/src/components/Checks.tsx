// A Concept's CHECKS and TESTS (plans/claim-trials.md §4–§5): what its
// readers are held to, each check with the messages that test it and a dot
// per verdict, and the changes tried against the page, each a diff with two
// rows of dots — without the piece and with it (before and after, for a
// rewording), the page a badge on its own row (`drawnOf`). An admin runs a
// check, adds one, tests a change and puts the wording that did better on
// the page; a member reads.
import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Check as CheckIcon, History, Loader2, Minus, Pencil, Play, Plus, X } from "lucide-react";
import { foldDiffLines, lineDiff, useStrutClient } from "@strut/kit";
import { readableText } from "strut/views";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { useChecks } from "../lib/read";
import {
  allSamples, askOf, capped, caseFor, caseLabel, costWords, countedOn, durationWords, medianWords, drawnOf, firstTimeWords, heldOf, messageOf, outcomeOf, pastJobLabel, pastJobsOf, replyOf, runningWords, samplesOf, speakerLabel, spendOf, spendWords, tally, tallyWords, unopenedOf, unopenedWords, useLabel, verdictOf, workflowFor,
  type Check, type ChecksView, type PageTest, type PairsView, type Deliverable, type PastJob, type Sample,
} from "../lib/checks";
import { CLAIM_STATUS, byStatus, claimsUnavailable, evidenceLine } from "../lib/learning";
import { SectionLabel } from "./bits";

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const ADD = "bg-emerald-500/10 text-emerald-900 dark:text-emerald-100";
const DEL = "bg-red-500/10 text-red-900 dark:text-red-100";

/** A sample picked: where it was clicked, so the same run drawn twice lights once. */
interface Picked {
  at: string;
  sample: Sample;
}

function Dots({ samples, at, picked, onPick }: { samples: readonly Sample[]; at: string; picked: Picked | null; onPick: (p: Picked) => void }) {
  const { more, shown } = capped(samples);
  if (!samples.length) return <span className="text-xs text-muted-foreground">Not run yet</span>;
  return (
    <span className="inline-flex flex-wrap items-center gap-[3px]" data-testid="check-dots">
      {more > 0 && (
        <span className="mr-1 text-xs tabular-nums text-muted-foreground" title={`${more} earlier sample${more === 1 ? "" : "s"}`}>
          +{more}
        </span>
      )}
      {shown.map((s) => (
        <button
          key={s.run}
          type="button"
          onClick={() => onPick({ at, sample: s })}
          aria-label={s.supports ? "Passed sample" : "Failed sample"}
          data-pass={s.supports}
          className={cn(
            "size-2.5 rounded-full",
            s.supports ? "bg-emerald-500" : "bg-rose-500",
            picked?.at === at && picked.sample.run === s.run && "ring-2 ring-foreground ring-offset-1 ring-offset-background",
          )}
        />
      ))}
    </span>
  );
}

/** A row of a test: a label (with the concept's badge on the page's own row), the dots, the count. */
function Row({ label, concept, samples, at, picked, onPick }: { label: string; concept?: boolean; samples: readonly Sample[]; at: string; picked: Picked | null; onPick: (p: Picked) => void }) {
  const t = tally(samples);
  return (
    <div className="flex items-center gap-3 py-0.5">
      <span className="flex w-36 shrink-0 items-center gap-1.5 text-xs">
        {label}
        {concept && (
          <span className="rounded bg-sky-500/10 px-1.5 text-[11px] text-sky-700 dark:text-sky-300" data-testid="test-concept">
            concept
          </span>
        )}
      </span>
      <span className="min-w-0 flex-1">
        <Dots samples={samples} at={at} picked={picked} onPick={onPick} />
      </span>
      {t.judged > 0 && (
        <span className="text-xs font-medium tabular-nums">
          {t.passed}/{t.judged}
        </span>
      )}
    </div>
  );
}

/** The sample a dot opened: the message, the reply, the job it would have started (held) and the judge's line. Only a trial's run is opened. */
function SamplePanel({ sample, admin }: { sample: Sample; admin: boolean }) {
  const client = useStrutClient();
  const open = admin && sample.trial === true && !!sample.workflow;
  const q = useQuery({
    queryKey: ["knowledge", "sample", sample.workflow, sample.run],
    enabled: open,
    staleTime: Infinity,
    retry: false,
    queryFn: async () => {
      const r = await client.run("knowledge/sample", { workflow: sample.workflow, run: sample.run });
      return typeof r === "string" ? null : (r as { input: unknown; output?: unknown; error?: string });
    },
  });
  const held = q.data ? heldOf(q.data) : null;
  const ask = q.data ? askOf(q.data) : null;
  return (
    <div className="space-y-2 rounded-md bg-muted/50 p-3 text-xs" data-testid="check-sample">
      {open && q.isLoading && <Skeleton className="h-10" />}
      {q.data && (
        <>
          <div>
            <p className="text-muted-foreground">Message</p>
            <p className="whitespace-pre-wrap break-words">{readableText(messageOf(q.data.input), { multiline: true })}</p>
          </div>
          <div>
            <p className="text-muted-foreground">Reply</p>
            <p className="artifact-surface whitespace-pre-wrap break-words text-sm">{readableText(replyOf(q.data), { multiline: true })}</p>
          </div>
          {ask && (
            <div data-testid="check-sample-ask">
              <p className="text-muted-foreground">Question</p>
              <p className="artifact-surface whitespace-pre-wrap break-words text-sm">{readableText(ask, { multiline: true })}</p>
            </div>
          )}
          {held && (
            <div data-testid="check-sample-held">
              <p className="text-muted-foreground">The job it would have started (held: a trial starts none)</p>
              {held.title && <p className="font-medium">{readableText(held.title)}</p>}
              <p className="whitespace-pre-wrap break-words">{readableText(held.brief, { multiline: true })}</p>
              {held.rest.length > 0 && <p className="text-muted-foreground">{held.rest.map((r) => readableText(r)).join(" · ")}</p>}
            </div>
          )}
        </>
      )}
      {!open && !sample.trial && <p className="text-muted-foreground">A person's own work, judged as it happened: it is not opened here.</p>}
      {typeof sample.ms === "number" && (
        <p className="text-muted-foreground" data-testid="check-sample-spend">
          Took {spendWords([sample])}
        </p>
      )}
      <p className={cn("flex items-start gap-1.5", sample.supports ? "text-emerald-700 dark:text-emerald-300" : "text-amber-700 dark:text-amber-300")}>
        {sample.supports ? <CheckIcon className="mt-0.5 size-3.5 shrink-0" /> : <X className="mt-0.5 size-3.5 shrink-0" />}
        <span className="break-words">{sample.content || (sample.supports ? "Holds to the rule." : "Breaks the rule.")}</span>
      </p>
    </div>
  );
}

/** Two wordings, line by line: what the second has that the first lacks (added), and the reverse (taken out). */
function TextDiff({ before, after }: { before: string; after: string }) {
  const lines = useMemo(() => foldDiffLines(lineDiff(before, after), 1), [before, after]);
  return (
    <div className="overflow-x-auto rounded-md border font-mono text-xs" data-testid="test-diff">
      {lines.map((l, i) =>
        l.op === "gap" ? (
          <div key={i} className="bg-muted/40 px-2 py-0.5 text-muted-foreground">
            ⋯ {l.count} unchanged line{l.count === 1 ? "" : "s"}
          </div>
        ) : (
          <div key={i} className={cn("grid grid-cols-[1rem_minmax(0,1fr)]", l.op === "add" && ADD, l.op === "del" && DEL)}>
            <span className="select-none text-center text-muted-foreground">{l.op === "add" ? "+" : l.op === "del" ? "−" : ""}</span>
            <span className="whitespace-pre-wrap break-words pr-2">{l.text || " "}</span>
          </div>
        ),
      )}
    </div>
  );
}

/** A verdict's chip: green when the second row (with it, after) did better, amber when the first did, plain when neither. */
const chip = (good: boolean | undefined) =>
  good === undefined
    ? "text-muted-foreground"
    : good
      ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
      : "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300";

interface Acts {
  admin: boolean;
  /** Something is being asked of the server: the buttons wait. */
  busy: boolean;
  act: (what: () => Promise<void>) => Promise<void>;
  n: () => number | null;
  picked: Picked | null;
  onPick: (p: Picked) => void;
}

function CheckCard({ check, view, acts }: { check: Check; view: ChecksView; acts: Acts }) {
  const client = useStrutClient();
  const [message, setMessage] = useState("");
  const [flow, setFlow] = useState("");
  const { passed, judged } = tally(check.samples);
  const others = view.checks.filter((c) => c.id !== check.id);
  const known = workflowFor(check, others);
  const running = view.running.some((b) => b.claim === check.id);
  const at = `check:${check.id}`;
  const unopened = unopenedOf(check, view);
  // What a person said about it, when that is the newest word on it (a judge's verdict names nobody).
  const said = check.latest?.mode === "asserted" && check.latest.by ? evidenceLine(check.latest) : null;
  const setCases = (cases: Check["cases"]) => acts.act(async () => void (await client.run("knowledge/cases", { claim: check.id, cases })));
  const addJob = (job: string) => acts.act(async () => void (await client.run("knowledge/cases", { claim: check.id, fromJob: job })));
  const caseOf = () => caseFor(check, message, known ?? flow, view.concept, others);
  const add = () => {
    const c = caseOf();
    if (!c) return;
    void setCases([...check.cases, c]).then(() => setMessage(""));
  };
  return (
    <li className="space-y-2 rounded-lg border p-3" data-testid="concept-check" data-status={check.status}>
      <div className="flex items-start gap-2" title={(CLAIM_STATUS[check.status] ?? CLAIM_STATUS.unknown).means}>
        {!judged ? (
          <Minus className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        ) : passed === judged ? (
          <CheckIcon className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
        ) : passed ? (
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
        ) : (
          <X className="mt-0.5 size-4 shrink-0 text-rose-600 dark:text-rose-400" />
        )}
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="break-words text-sm font-medium leading-snug">{check.text}</p>
          <p className="text-xs text-muted-foreground">
            {speakerLabel(check.speaker)} · {judged ? `${tallyWords(check.samples)} ${countedOn(view)}` : unopened ? unopenedWords(unopened) : "Not run yet"}
          </p>
          {said && <p className="break-words text-xs text-muted-foreground">{said}</p>}
        </div>
        {acts.admin && (
          <Button
            size="sm"
            variant="outline"
            className="h-7 shrink-0"
            disabled={acts.busy || running || !check.cases.length}
            onClick={() => {
              const n = acts.n();
              if (n) void acts.act(async () => void (await client.run("knowledge/trial", { claim: check.id, n })));
            }}
            data-testid="check-run"
          >
            {running ? <Loader2 className="animate-spin" /> : <Play />}
            Run
          </Button>
        )}
      </div>
      <ul className="space-y-0.5 pl-6">
        {check.cases.map((c, k) => {
          const ran = check.samples.filter((s) => !!c.id && s.case === c.id);
          const missed = (c.id && view.unopened?.[c.id]) || 0;
          const spent = spendOf(ran);
          return (
            <li key={c.id ?? k} className="flex items-center gap-2" data-testid="check-case">
              <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={c.source ? `${readableText(caseLabel(c))}\n${firstTimeWords(c.source)}` : readableText(caseLabel(c))}>
                {c.source && <History className="mr-1 inline size-3 align-[-2px]" aria-label="From a past job" />}
                {readableText(caseLabel(c))}
              </span>
              {(ran.length > 0 || !missed) && <Dots samples={ran} at={`${at}:${c.id ?? k}`} picked={acts.picked} onPick={acts.onPick} />}
              {missed > 0 && (
                <span className="shrink-0 text-xs text-muted-foreground" data-testid="check-case-unopened">
                  {unopenedWords(missed)}
                </span>
              )}
              {spent && (
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground" title={spent.runs > 1 ? `On average over ${spent.runs} runs` : undefined} data-testid="check-case-spend">
                  {spendWords(ran)}
                </span>
              )}
              {acts.admin && (
                <button type="button" aria-label="Remove this message" disabled={acts.busy} onClick={() => void setCases(check.cases.filter((_, i) => i !== k))} className="rounded p-0.5 text-muted-foreground hover:text-foreground">
                  <X className="size-3" />
                </button>
              )}
            </li>
          );
        })}
        {!check.cases.length && <li className="text-xs text-muted-foreground">No message tests this yet.</li>}
        {acts.admin && (
          <li className="flex items-center gap-1.5 pt-1">
            {!known && <Input value={flow} onChange={(e) => setFlow(e.target.value)} placeholder="orchestrator" aria-label="The workflow the message goes to" className="h-7 w-28 text-xs" />}
            <Input
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && add()}
              placeholder="Can you deploy this for me?"
              aria-label="A message that tests this check"
              className="h-7 min-w-0 flex-1 text-xs"
              data-testid="check-message"
            />
            <Button size="sm" variant="ghost" className="h-7" disabled={acts.busy || !caseOf()} onClick={add} data-testid="check-add-message">
              <Plus />
              Add message
            </Button>
            <PastJobPicker busy={acts.busy} onPick={addJob} />
          </li>
        )}
      </ul>
      {acts.picked?.at.startsWith(at) && <SamplePanel sample={acts.picked.sample} admin={acts.admin} />}
      {test.pairs && <PairRows pairs={test.pairs} />}
    </li>
  );
}

/** What one deliverable came to, in a few lines. */
function DeliverableLines({ d }: { d: Deliverable }) {
  return (
    <div className="space-y-0.5 text-xs">
      {d.artifacts.map((a, i) => (
        <p key={i} className="truncate">
          {a.title ?? a.path ?? a.url ?? a.app ?? "Untitled"}
          {a.kind && <span className="text-muted-foreground"> · {a.kind}</span>}
        </p>
      ))}
      {d.held.map((h, i) => (
        <p key={`h${i}`} className="truncate">
          {h.kind === "pull-request" ? `Pull request: ${h.title ?? h.branch ?? ""}` : `Push to ${h.branch ?? "a branch"}`}
        </p>
      ))}
      {!d.artifacts.length && !d.held.length && <p className="line-clamp-3 text-muted-foreground">{d.text || "Nothing delivered"}</p>}
    </div>
  );
}

/** A test of past jobs: a row per case, each pair's deliverables and the judge's reasons. */
function PairRows({ pairs }: { pairs: PairsView }) {
  const words = (t: PairsView["overall"]) => [`won ${t.wins}`, `lost ${t.losses}`, `same ${t.same}`, ...(t.p !== undefined ? [`p ${t.p < 0.001 ? "< 0.001" : t.p.toFixed(3)}`] : [])].join(" · ");
  return (
    <div className="space-y-2 border-t pt-2" data-testid="test-pairs">
      <p className="text-xs">
        <span className="font-medium">After, against before:</span> <span className="tabular-nums">{words(pairs.overall)}</span>
        {pairs.waiting > 0 && <span className="text-muted-foreground"> · {pairs.waiting} waiting</span>}
      </p>
      <ul className="space-y-2">
        {pairs.cases.map((c) => (
          <li key={c.case} className="rounded border p-2" data-testid="test-pair-case">
            <p className="line-clamp-2 text-xs">{c.request ?? c.case}</p>
            <p className="text-xs tabular-nums text-muted-foreground">
              {words(c.tally)} · before {medianWords(c.tally, "base")} · after {medianWords(c.tally, "change")}
            </p>
            {c.pairs.map((p) => (
              <details key={p.pair} className="mt-1">
                <summary className="cursor-pointer text-xs">
                  Pair {p.pair + 1}: {p.contaminated ? "not judged" : p.better === "change" ? "after is better" : p.better === "base" ? "before is better" : "same"}
                </summary>
                <div className="mt-1 grid grid-cols-2 gap-2">
                  {(["base", "change"] as const).map((side) => (
                    <div key={side} className="space-y-1">
                      <p className="text-[11px] font-medium text-muted-foreground">
                        {side === "base" ? "Before" : "After"} · <span className="tabular-nums">{durationWords(p.ms[side])} · {costWords(p.cost[side])}</span>
                      </p>
                      <DeliverableLines d={p.deliverables[side]} />
                    </div>
                  ))}
                </div>
                {!p.contaminated &&
                  p.reasons.filter(Boolean).map((r, i) => (
                    <p key={i} className="mt-1 text-xs text-muted-foreground">
                      {r}
                    </p>
                  ))}
              </details>
            ))}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** "Add a past job": a job picker, the viewer's own jobs first. Its first message becomes a case. */
function PastJobPicker({ busy, onPick }: { busy: boolean; onPick: (job: string) => void }) {
  const client = useStrutClient();
  const [open, setOpen] = useState(false);
  const jobs = useQuery({
    queryKey: ["past-jobs"],
    enabled: open,
    queryFn: async () => pastJobsOf(((await client.run("job/list", { limit: 100 })) as { jobs?: PastJob[] }).jobs ?? []),
  });
  if (!open)
    return (
      <Button size="sm" variant="ghost" className="h-7" disabled={busy} onClick={() => setOpen(true)} data-testid="check-add-job">
        <History />
        Add a past job
      </Button>
    );
  return (
    <select
      autoFocus
      aria-label="A past job"
      className="h-7 max-w-56 rounded-md border bg-background px-1 text-xs"
      disabled={busy || jobs.isLoading}
      defaultValue=""
      onChange={(e) => {
        if (e.target.value) onPick(e.target.value);
        setOpen(false);
      }}
      onBlur={() => setOpen(false)}
      data-testid="check-job-picker"
    >
      <option value="" disabled>
        {jobs.isLoading ? "Loading…" : jobs.data?.length ? "Pick a job" : "No jobs yet"}
      </option>
      {(jobs.data ?? []).map((j) => (
        <option key={j.job} value={j.job}>
          {pastJobLabel(j)}
        </option>
      ))}
    </select>
  );
}

function TestCard({ test, view, acts, onUsed }: { test: PageTest; view: ChecksView; acts: Acts; onUsed: (note: string | null) => void }) {
  const client = useStrutClient();
  const running = view.running.some((b) => b.test === test.id);
  const outcome = running ? "none" : outcomeOf(allSamples(test.page), allSamples(test.change));
  const drawn = useMemo(() => drawnOf(test), [test]);
  const verdict = verdictOf(drawn, outcome);
  const useIt = useLabel(drawn, outcome);
  const at = `test:${test.id}`;
  // A page from git with nowhere to write it here: its wording is its file's.
  const usable = test.live && !(view.fromGit && !view.fromGit.checkout);
  const use = () =>
    acts.act(async () => {
      const r = (await client.run("knowledge/use", { test: test.id })) as { landed?: true; proposed?: { proposal: string; checkout: string } };
      if (r.proposed) {
        // A page whose text comes from git: the change is written to its file on an admin's yes, given here.
        const out = (await client.run("proposal/decide", { id: r.proposed.proposal, action: "accept" })) as { status: string; result?: { error?: string } };
        onUsed(out.status === "applied" ? `Written to the concept's file in ${r.proposed.checkout}.` : `It could not be written: ${out.result?.error ?? "the step failed"}`);
      } else onUsed(null);
    });
  return (
    <li className="space-y-2 rounded-lg border p-3" data-testid="concept-test">
      <TextDiff before={test[drawn.order[0]].docs} after={test[drawn.order[1]].docs} />
      {view.checks.map((c) => (
        <div key={c.id}>
          {view.checks.length > 1 && <p className="truncate pt-1 text-xs text-muted-foreground">{c.text}</p>}
          {drawn.order.map((s, i) => (
            <Row
              key={s}
              label={drawn.labels[i]!}
              concept={s === "page" && test.live}
              samples={test[s].samples[c.id] ?? []}
              at={`${at}:${s}:${c.id}`}
              picked={acts.picked}
              onPick={acts.onPick}
            />
          ))}
        </div>
      ))}
      {drawn.order.some((s) => spendOf(allSamples(test[s]))) && (
        <p className="text-xs tabular-nums text-muted-foreground" data-testid="test-spend">
          {drawn.order.map((s, i) => `${drawn.labels[i]}: ${spendWords(allSamples(test[s])) || "—"}`).join("; ")}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {verdict ? (
          <span className={cn("rounded border px-1.5 text-[11px]", chip(verdict.good))} data-testid="test-outcome" data-outcome={outcome}>
            {verdict.words}
          </span>
        ) : (
          <span className="text-xs text-muted-foreground">{running ? "Running…" : "Not run yet"}</span>
        )}
        {!test.live && <span className="text-xs text-muted-foreground">On an earlier wording of the concept</span>}
        <span className="flex-1" />
        {acts.admin && usable && useIt && (
          <Button size="sm" variant="outline" className="h-7" disabled={acts.busy} onClick={() => void use()} data-testid="test-use">
            {useIt}
          </Button>
        )}
        {acts.admin && test.live && (
          <Button
            size="sm"
            variant="ghost"
            className="h-7"
            disabled={acts.busy || running}
            onClick={() => {
              const n = acts.n();
              if (n) void acts.act(async () => void (await client.run("knowledge/test", { test: test.id, n })));
            }}
            data-testid="test-again"
          >
            Test again
          </Button>
        )}
      </div>
      {acts.picked?.at.startsWith(at) && <SamplePanel sample={acts.picked.sample} admin={acts.admin} />}
    </li>
  );
}

/** The checks on the Concept `name` and the tests of its page (`id`, so a namesake elsewhere never lends it its own). */
export function ChecksSection({ id, name, admin, wide, onWide }: { id: string; name: string; admin: boolean; wide: boolean; onWide: (wide: boolean) => void }) {
  const client = useStrutClient();
  const qc = useQueryClient();
  const q = useChecks(name);
  const [typed, setTyped] = useState("4");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [sentence, setSentence] = useState("");

  if (q.isLoading) return <Skeleton className="h-10" />;
  if (q.isError) {
    return (
      <p className="text-xs text-muted-foreground" data-testid="checks-unavailable">
        {claimsUnavailable(errorText(q.error))}
      </p>
    );
  }
  const view = q.data;
  if (!view || view.ref_id !== id) return null;

  const act = async (what: () => Promise<void>) => {
    setBusy(true);
    setNote(null);
    try {
      await what();
      await qc.invalidateQueries({ queryKey: ["knowledge", "checks", name] });
    } catch (err) {
      setNote(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  const n = () => {
    const v = samplesOf(typed);
    if (!v) setNote("Samples is a whole number from 1 to 20.");
    return v;
  };
  const acts: Acts = { admin, busy, act, n, picked, onPick: (p) => setPicked(picked?.at === p.at && picked.sample.run === p.sample.run ? null : p) };
  const going = runningWords(view.running);
  const anyCase = view.checks.some((c) => c.cases.length);
  const testIt = () => {
    const samples = n();
    if (!samples || draft === null) return;
    void act(async () => {
      await client.run("knowledge/test", { concept: name, docs: draft, n: samples });
      setDraft(null);
    });
  };

  // Closed, the card says what the page is held to and how it does; opened, everything else.
  if (!wide) {
    return (
      <section className="space-y-1.5" data-testid="concept-checks">
        <SectionLabel>
          Checks <span className="tabular-nums">{view.checks.length || ""}</span>
        </SectionLabel>
        {!view.checks.length && <p className="text-xs text-muted-foreground">No checks on this concept yet.</p>}
        <ul className="space-y-2">
          {[...view.checks].sort(byStatus).map((c) => (
            <li key={c.id} className="space-y-0.5" data-testid="concept-check" data-status={c.status}>
              <p className="break-words text-sm">{c.text}</p>
              <div className="flex items-center gap-2">
                {c.samples.length > 0 || !unopenedOf(c, view) ? (
                  <Dots samples={c.samples} at={`check:${c.id}`} picked={null} onPick={() => onWide(true)} />
                ) : (
                  <span className="text-xs text-muted-foreground">{unopenedWords(unopenedOf(c, view))}</span>
                )}
                {c.samples.length > 0 && <span className="text-xs text-muted-foreground">{tallyWords(c.samples)}</span>}
              </div>
            </li>
          ))}
        </ul>
        {(admin || view.tests.length > 0) && (
          <button type="button" onClick={() => onWide(true)} className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
            {admin ? "Run them, or test a change" : `${view.tests.length} test${view.tests.length === 1 ? "" : "s"} of this concept`}
          </button>
        )}
      </section>
    );
  }

  return (
    <section className="space-y-3" data-testid="concept-checks">
      <div className="flex flex-wrap items-center gap-2">
        <SectionLabel>
          Checks <span className="tabular-nums">{view.checks.length || ""}</span>
        </SectionLabel>
        {going && (
          <span className="flex items-center gap-1 text-xs text-muted-foreground" data-testid="checks-running">
            <Loader2 className="size-3 animate-spin" />
            {going}
          </span>
        )}
        <span className="flex-1" />
        {admin && (
          <>
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
              Samples
              <Input value={typed} onChange={(e) => setTyped(e.target.value)} inputMode="numeric" aria-label="Samples of each message" className="h-7 w-12 text-center text-xs" data-testid="checks-samples" />
            </label>
            {draft === null && (
              <Button size="sm" variant="outline" className="h-7" onClick={() => setDraft(view.docs)} data-testid="checks-try">
                <Pencil />
                Try a change
              </Button>
            )}
          </>
        )}
      </div>
      {(note ?? view.problem) && (
        <p className="break-words text-xs text-rose-700 dark:text-rose-300" data-testid="checks-note">
          {note ?? view.problem}
        </p>
      )}

      {draft !== null && (
        <div className="space-y-2 rounded-lg border p-3" data-testid="checks-draft">
          <p className="text-xs text-muted-foreground">Change the concept, then test it against the concept as it is. The concept itself stays as it is.</p>
          <Textarea value={draft} onChange={(e) => setDraft(e.target.value)} className="max-h-96 min-h-40 font-mono text-xs md:text-xs" aria-label="The concept's text" data-testid="checks-draft-text" />
          {!anyCase && <p className="text-xs text-muted-foreground">No check here has a message yet: add one first, so there is something to run.</p>}
          <div className="flex items-center justify-end gap-2">
            <Button size="sm" variant="ghost" className="h-7" onClick={() => setDraft(null)}>
              Cancel
            </Button>
            <Button size="sm" variant="outline" className="h-7" disabled={busy || !anyCase || draft.trim() === view.docs.trim() || !draft.trim()} onClick={testIt} data-testid="checks-test-it">
              {busy ? <Loader2 className="animate-spin" /> : <Play />}
              Test it
            </Button>
          </div>
        </div>
      )}

      {!view.checks.length && <p className="text-xs text-muted-foreground">No checks on this concept yet.</p>}
      <ul className="space-y-2">
        {[...view.checks].sort(byStatus).map((c) => (
          <CheckCard key={c.id} check={c} view={view} acts={acts} />
        ))}
      </ul>
      {admin && (
        <div className="flex items-center gap-1.5">
          <Input value={sentence} onChange={(e) => setSentence(e.target.value)} placeholder="It never says it works in the background" aria-label="A new check: one sentence" className="h-7 min-w-0 flex-1 text-xs" data-testid="checks-new" />
          <Button
            size="sm"
            variant="ghost"
            className="h-7"
            disabled={busy || !sentence.trim()}
            onClick={() => void act(async () => void (await client.run("knowledge/add-check", { concept: name, text: sentence }))).then(() => setSentence(""))}
            data-testid="checks-add"
          >
            <Plus />
            Add check
          </Button>
        </div>
      )}

      {view.tests.length > 0 && (
        <>
          <SectionLabel>
            Tests <span className="tabular-nums">{view.tests.length}</span>
          </SectionLabel>
          {admin && view.fromGit && !view.fromGit.checkout && (
            <p className="text-xs text-muted-foreground">This concept's text comes from git ({view.fromGit.set}), so a wording that does better is put in its file, not here.</p>
          )}
          <ul className="space-y-2">
            {view.tests.map((t) => (
              <TestCard
                key={t.id}
                test={t}
                view={view}
                acts={acts}
                onUsed={(said) => {
                  setNote(said);
                  // The page changed: its text, its version and what every reader of it shows.
                  void qc.invalidateQueries();
                }}
              />
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

// EXPERIMENTS (plans/experiments.md "Starting one"; plans/datasets-and-
// training.md item 2): the trials kept here, newest first, each a task set
// or a check run on its arms (branches), and one opened: each arm's samples
// judged and passed, lost, time and cost, against the first; each case by
// arm; each sample that failed or has no verdict, with why, opened. An admin
// starts one from a task set, the arms and a budget, and stops one that runs
// (`knowledge/trial`); `knowledge/trials` reads them.
import { useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { FlaskConical, Loader2, X } from "lucide-react";
import { useStrutClient } from "@strut/kit";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { armLine, caseName, compareWord, failedRows, leftRows, money, type SampleRow, type TrialList, type TrialView } from "../lib/experiments";
import { SectionLabel } from "./bits";
import { SamplePanel } from "./Checks";

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const answer = <T,>(r: unknown): T => {
  if (typeof r === "string") throw new Error(r);
  return r as T;
};

/** The experiments, in place of the graph. */
export function ExperimentsView({ onClose, lead }: { onClose: () => void; lead?: ReactNode }) {
  const client = useStrutClient();
  const list = useQuery({
    queryKey: ["knowledge", "trials"],
    refetchInterval: 10_000,
    retry: false,
    queryFn: async () => answer<TrialList>(await client.run("knowledge/trials", {})),
  });
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="experiments">
      <header className="flex shrink-0 items-center gap-2 border-b px-3 py-2">
        {lead}
        <FlaskConical className="size-4 text-muted-foreground" />
        <h2 className="text-sm font-semibold">Experiments</h2>
        <span className="flex-1" />
        <button type="button" onClick={onClose} aria-label="Close" className="rounded p-1 text-muted-foreground hover:text-foreground">
          <X className="size-4" />
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <div className="mx-auto flex max-w-4xl flex-col gap-4">
          {list.isPending && <Skeleton className="h-24" />}
          {list.isError && <p className="text-sm text-muted-foreground">{errorText(list.error)}</p>}
          {list.data && <StartForm list={list.data} onStarted={setOpen} />}
          {list.data && (
            <section className="space-y-2">
              <SectionLabel>Runs</SectionLabel>
              {!list.data.trials.length && <p className="text-sm text-muted-foreground">No experiments yet.</p>}
              {list.data.trials.map((t) => (
                <div key={t.id} className="rounded-lg border">
                  <button type="button" onClick={() => setOpen(open === t.id ? null : t.id)} className="flex w-full items-center gap-3 px-3 py-2 text-left text-sm" data-testid="experiment-row">
                    <span className="min-w-0 flex-1 truncate font-medium">{t.package ?? "A check"}</span>
                    <span className="truncate text-muted-foreground">{t.arms.join(" vs ")}</span>
                    <span className="tabular-nums text-muted-foreground">
                      {t.done}/{t.samples}
                      {t.lost ? `, ${t.lost} lost` : ""}
                    </span>
                    <span className="tabular-nums text-muted-foreground">{t.budget ? `${money(t.budget.spentUsd)} of ${money(t.budget.usd)}` : money(t.cost)}</span>
                    <span className={cn("text-xs", t.status === "running" ? "text-amber-600" : "text-muted-foreground")}>{t.status}</span>
                  </button>
                  {open === t.id && <TrialDetail id={t.id} />}
                </div>
              ))}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}

/** Start one: a task set, the arms to compare, samples of each case, a budget. */
function StartForm({ list, onStarted }: { list: TrialList; onStarted: (id: string) => void }) {
  const client = useStrutClient();
  const qc = useQueryClient();
  const [set, setSet] = useState(list.sets[0]?.package ?? "");
  const [arms, setArms] = useState<string[]>(["main"]);
  const [n, setN] = useState("4");
  const [budget, setBudget] = useState("10");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  if (!list.sets.length) return <p className="text-sm text-muted-foreground">No task set is installed here.</p>;
  const toggle = (b: string) => setArms(arms.includes(b) ? arms.filter((x) => x !== b) : [...arms, b]);
  const start = async () => {
    setBusy(true);
    setNote(null);
    try {
      const out = answer<{ batch: { id: string } }>(await client.run("knowledge/trial", { package: set, branches: arms, n: Number(n), budgetUsd: Number(budget) }));
      await qc.invalidateQueries({ queryKey: ["knowledge", "trials"] });
      onStarted(out.batch.id);
    } catch (err) {
      setNote(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="space-y-2 rounded-lg border p-3" data-testid="experiment-form">
      <SectionLabel>New experiment</SectionLabel>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <select value={set} onChange={(e) => setSet(e.target.value)} className="h-9 rounded-md border bg-background px-2" aria-label="Task set">
          {list.sets.map((s) => (
            <option key={s.package} value={s.package}>
              {s.package} ({s.cases} cases)
            </option>
          ))}
        </select>
        {["main", ...(list.branches ?? [])].map((b) => (
          <label key={b} className="flex items-center gap-1">
            <input type="checkbox" checked={arms.includes(b)} onChange={() => toggle(b)} />
            {b}
          </label>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <label className="flex items-center gap-1">
          Samples of each
          <Input className="h-9 w-16" type="number" min={1} value={n} onChange={(e) => setN(e.target.value)} />
        </label>
        <label className="flex items-center gap-1">
          Budget $
          <Input className="h-9 w-20" type="number" min={1} value={budget} onChange={(e) => setBudget(e.target.value)} />
        </label>
        <Button size="sm" disabled={busy || !set || !arms.length || !(Number(n) >= 1) || !(Number(budget) > 0)} onClick={start} data-testid="experiment-start">
          {busy && <Loader2 className="size-3.5 animate-spin" />}
          Start
        </Button>
      </div>
      {note && <p className="text-xs text-rose-700 dark:text-rose-300">{note}</p>}
    </section>
  );
}

/** Samples, a row each, opened at a click when there is a run to open. */
function SampleRows({ view, label, rows, testId }: { view: TrialView; label: string; rows: SampleRow[]; testId: string }) {
  const [open, setOpen] = useState<string | null>(null);
  if (!rows.length) return null;
  const cases = new Map(view.cases.map((c) => [c.id, c]));
  return (
    <section className="space-y-1" data-testid={testId}>
      <SectionLabel>{label}</SectionLabel>
      {rows.map((r) => (
        <div key={r.key}>
          <button
            type="button"
            disabled={!r.sample}
            onClick={() => setOpen(open === r.key ? null : r.key)}
            aria-expanded={open === r.key}
            className="flex w-full items-center gap-3 rounded px-1 py-1 text-left enabled:hover:bg-muted/50"
            data-testid={`${testId}-row`}
          >
            <span className="w-24 shrink-0 truncate font-medium">{r.arm}</span>
            <span className="min-w-0 flex-1 truncate">{caseName(cases.get(r.case))}</span>
            <span className="min-w-0 flex-1 truncate text-muted-foreground" title={r.words}>
              {r.words}
            </span>
          </button>
          {open === r.key && r.sample && <SamplePanel sample={r.sample} admin />}
        </div>
      ))}
    </section>
  );
}

/** One run: each arm against the first, each case by arm, then its samples that failed or have no verdict; `Stop` while it runs. */
function TrialDetail({ id }: { id: string }) {
  const client = useStrutClient();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const stop = async () => {
    setBusy(true);
    setNote(null);
    try {
      answer(await client.run("knowledge/trial", { stop: id }));
    } catch (err) {
      setNote(errorText(err));
    } finally {
      await qc.invalidateQueries({ queryKey: ["knowledge", "trial", id] });
      await qc.invalidateQueries({ queryKey: ["knowledge", "trials"] });
      setBusy(false);
    }
  };
  const q = useQuery({
    queryKey: ["knowledge", "trial", id],
    refetchInterval: (query) => ((query.state.data as TrialView | undefined)?.status ?? "running") === "running" ? 10_000 : false,
    retry: false,
    queryFn: async () => answer<TrialView>(await client.run("knowledge/trials", { trial: id })),
  });
  if (q.isPending) return <Skeleton className="m-3 h-16" />;
  if (q.isError) return <p className="p-3 text-sm text-muted-foreground">{errorText(q.error)}</p>;
  const v = q.data;
  return (
    <div className="space-y-3 border-t p-3 text-sm" data-testid="experiment-detail">
      {v.status === "running" && (
        <div className="flex items-center justify-end gap-2">
          {note && <p className="text-xs text-rose-700 dark:text-rose-300">{note}</p>}
          <Button size="sm" variant="outline" disabled={busy || !!v.stopped} onClick={stop} data-testid="experiment-stop">
            {v.stopped ? "Stopping" : "Stop"}
          </Button>
        </div>
      )}
      <table className="w-full text-left">
        <thead className="text-xs text-muted-foreground">
          <tr>
            <th className="font-normal">Arm</th>
            <th className="font-normal">Passed</th>
            <th className="font-normal">Lost</th>
            <th className="font-normal">Time</th>
            <th className="font-normal">Cost</th>
            <th className="font-normal">Against {v.arms[0]?.branch}</th>
          </tr>
        </thead>
        <tbody className="tabular-nums">
          {v.arms.map((a) => (
            <tr key={a.branch}>
              <td className="font-medium">{a.branch}</td>
              <td>{armLine(a)}</td>
              <td>{a.lost || ""}</td>
              <td>{a.done ? `${Math.round(a.ms / a.done / 1000)} s each` : ""}</td>
              <td>{money(a.cost)}</td>
              <td>{a.compare ? compareWord(a.compare) : ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <table className="w-full text-left">
        <thead className="text-xs text-muted-foreground">
          <tr>
            <th className="font-normal">Case</th>
            {v.arms.map((a) => (
              <th key={a.branch} className="font-normal">
                {a.branch}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="tabular-nums">
          {v.cases.map((c) => (
            <tr key={c.id}>
              <td className="max-w-xs truncate" title={c.request}>
                {caseName(c)}
              </td>
              {c.arms.map((a, i) => (
                <td key={i}>
                  {a.judged ? `${a.passed}/${a.judged}` : ""}
                  {a.lost ? ` (${a.lost} lost)` : ""}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <SampleRows view={v} label="Failed" rows={failedRows(v)} testId="experiment-failed" />
      <SampleRows view={v} label="No verdict" rows={leftRows(v)} testId="experiment-left" />
    </div>
  );
}

// The Concepts a run read, inline in the conversation: one group for who
// read them before any plan ("Concepts: Orchestrator", "Concepts: Job"), and
// a job's plan with the Concepts read under each step, which fold open and
// shut. Each name opens the Knowledge app's graph round that Concept, in a
// new tab (lib/jobs.ts `conceptLink` with `open: "tab"`). What each run read is strut's, folded
// off its log (`concepts` on a turn and on each run of `job/get`).
import { Fragment, useState, type ReactNode } from "react";
import { ChevronRight, Circle, CircleCheck, LoaderCircle } from "lucide-react";
import { useHost } from "@strut/kit";
import { ConceptNodeIcon, SeededConceptIcon } from "strut/views";
import { cn } from "@/lib/utils";
import { conceptLink, type LiveItem } from "../lib/jobs";
import { foldEarlier, type PlanStep } from "../lib/trace";
import type { RunConcept } from "../lib/types";
import { ConceptHoverCard } from "./ConceptHoverCard";

const plural = (n: number) => `${n} ${n === 1 ? "Concept" : "Concepts"}`;

/** The names, each previewing on hover and opening its Concept in Knowledge in a new tab. */
export function ConceptNames({ concepts, className }: { concepts: readonly RunConcept[]; className?: string }) {
  const host = useHost();
  return (
    <p className={cn("min-w-0 text-xs leading-5 text-muted-foreground", className)} data-testid="concept-names">
      {concepts.map((c, i) => (
        <Fragment key={c.peer ? `@${c.peer}:${c.ref_id}` : c.ref_id}>
          {i > 0 && ", "}
          <ConceptHoverCard concept={c}>
            <button
              type="button"
              onClick={() => void host.openLink(conceptLink(c.ref_id, { open: "tab" }))}
              data-testid="concept-pill"
              className="inline-flex cursor-pointer items-center gap-1 underline-offset-2 transition-colors hover:text-foreground hover:underline"
            >
              <span>{c.name}</span>
              <SeededConceptIcon seeded={c.seeded} repository={c.seededRepo} size={11} />
            </button>
          </ConceptHoverCard>
        </Fragment>
      ))}
    </p>
  );
}

/** "Concepts: <who>", folding open and shut over the names. */
export function ConceptGroup({ who, concepts, defaultOpen = false, className }: { who: string; concepts: readonly RunConcept[]; defaultOpen?: boolean; className?: string }) {
  const [open, setOpen] = useState<boolean | null>(null);
  const shown = open ?? defaultOpen;
  if (!concepts.length) return null;
  return (
    <div className={cn("min-w-0", className)} data-testid="concept-group" data-who={who}>
      <Fold open={shown} onToggle={() => setOpen(!shown)}>
        <ConceptNodeIcon aria-hidden className="size-3.5 shrink-0" />
        <span className="font-medium text-foreground/80">Concepts: {who}</span>
        <span className="tabular-nums">{concepts.length}</span>
      </Fold>
      {shown && <ConceptNames concepts={concepts} className="pl-5" />}
    </div>
  );
}

/** A job run's plan, each step with the Concepts read while it was under
 *  way: the step under way open while the job runs, the rest folded to a
 *  count; a step that read none is the plain checklist line. An earlier
 *  turn's steps, all done, fold into one row ahead of them (`foldEarlier`). */
export function Plan({ steps, running }: { steps: readonly PlanStep[]; running: boolean }) {
  const [showEarlier, setShowEarlier] = useState(false);
  if (!steps.length) return null;
  const fold = foldEarlier(steps);
  const n = fold.earlier.length;
  return (
    <ul className="space-y-0.5 py-0.5" data-testid="job-checklist">
      {n > 0 && (
        <li className="text-xs" data-testid="plan-earlier">
          <button
            type="button"
            onClick={() => setShowEarlier(!showEarlier)}
            aria-expanded={showEarlier}
            className="flex w-full cursor-pointer items-start gap-1.5 rounded text-left text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
          >
            <StepIcon state="done" />
            <span>{n} earlier {n === 1 ? "step" : "steps"}</span>
            <ChevronRight aria-hidden className={cn("mt-0.5 size-3 shrink-0 transition-transform", showEarlier && "rotate-90")} />
          </button>
          {showEarlier && (
            <ul className="mt-0.5 space-y-0.5 border-b border-dashed border-border pb-1 opacity-70">
              {fold.earlier.map((step, i) => (
                <PlanRow key={`e${i}:${step.text}`} step={step} running={running} />
              ))}
            </ul>
          )}
        </li>
      )}
      {fold.steps.map((step, i) => (
        <PlanRow key={`${i}:${step.text}`} step={step} running={running} />
      ))}
    </ul>
  );
}

function PlanRow({ step, running }: { step: PlanStep; running: boolean }) {
  const [open, setOpen] = useState<boolean | null>(null);
  const shown = open ?? (running && step.state === "doing");
  const n = step.concepts.length;
  const line = (
    <>
      <StepIcon state={step.state} />
      <span className={cn("min-w-0 flex-1", step.state === "doing" ? "font-medium text-foreground" : step.state === "todo" ? "text-foreground" : "text-muted-foreground")}>{step.text}</span>
      {n > 0 && (
        <span className="ml-2 inline-flex shrink-0 items-center gap-1 text-muted-foreground" data-testid="step-concepts-count">
          <ConceptNodeIcon aria-hidden className="size-3" />
          {plural(n)}
          <ChevronRight aria-hidden className={cn("size-3 transition-transform", shown && "rotate-90")} />
        </span>
      )}
    </>
  );
  return (
    <li className="text-xs" data-state={step.state ?? "past"} data-testid="plan-step">
      {n > 0 ? (
        <button type="button" onClick={() => setOpen(!shown)} aria-expanded={shown} className="flex w-full cursor-pointer items-start gap-1.5 rounded text-left transition-colors hover:bg-muted/60">
          {line}
        </button>
      ) : (
        <div className="flex items-start gap-1.5">{line}</div>
      )}
      {shown && n > 0 && (
        <div className="flex min-w-0 items-start gap-1.5 pb-0.5 pl-5 text-muted-foreground">
          <span className="shrink-0 text-xs leading-5">Concepts:</span>
          <ConceptNames concepts={step.concepts} />
        </div>
      )}
    </li>
  );
}

function StepIcon({ state }: { state?: LiveItem["state"] }) {
  if (state === "done") return <CircleCheck className="mt-px size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-label="Done" />;
  if (state === "doing") return <LoaderCircle className="mt-px size-3.5 shrink-0 animate-spin text-amber-600 dark:text-amber-400" aria-label="Under way" />;
  return <Circle className="mt-px size-3.5 shrink-0 text-muted-foreground/60" aria-label={state === "todo" ? "To do" : "A step"} />;
}

function Fold({ open, onToggle, children }: { open: boolean; onToggle: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      className="flex max-w-full cursor-pointer items-center gap-1.5 rounded text-xs text-muted-foreground transition-colors hover:text-foreground"
    >
      <ChevronRight aria-hidden className={cn("size-3 shrink-0 transition-transform", open && "rotate-90")} />
      {children}
    </button>
  );
}

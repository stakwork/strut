// The Concepts one turn (or one job run) read or was given, on the exchange
// itself: folded, one quiet line — the book, how many, the first names —
// and opened, a row per Concept with how the run used it. A name opens the
// Concept in the Knowledge app, alone in a new tab (its graph, its text and
// its parents' — too big for a side panel). Only this run's: what the whole
// conversation read is "Concepts read", in the artifacts panel.
import { useState } from "react";
import { ArrowUpRight, BookOpen, ChevronRight } from "lucide-react";
import { useHost } from "@strut/kit";
import { cn } from "@/lib/utils";
import { conceptLink } from "../lib/jobs";
import { USE_WORDS } from "../lib/trace";
import type { RunConcept } from "../lib/types";
import { ConceptHoverCard } from "./ConceptHoverCard";

export function ConceptStrip({ concepts, className }: { concepts: readonly RunConcept[]; className?: string }) {
  const host = useHost();
  const [open, setOpen] = useState(false);
  if (!concepts.length) return null;
  const count = `${concepts.length} Concept${concepts.length === 1 ? "" : "s"}`;
  return (
    <div className={cn("min-w-0 px-1 text-xs text-muted-foreground", className)} data-testid="concept-strip">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex w-full min-w-0 cursor-pointer items-center gap-1.5 text-left transition-colors hover:text-foreground"
        data-testid="concept-strip-toggle"
      >
        <ChevronRight aria-hidden className={cn("size-3 shrink-0 transition-transform duration-150", open && "rotate-90")} />
        <BookOpen aria-hidden className="size-3.5 shrink-0" />
        <span className="shrink-0">{count}</span>
        {!open && <span className="min-w-0 truncate opacity-80">· {concepts.map((c) => c.name).join(", ")}</span>}
      </button>
      {open && (
        <ul className="mt-1 space-y-0.5 border-l pl-3 ml-1.5" data-testid="concept-list">
          {concepts.map((c) => (
            <li key={c.peer ? `@${c.peer}:${c.ref_id}` : c.ref_id} className="flex min-w-0 items-baseline gap-1.5">
              <ConceptHoverCard concept={c}>
                {c.peer ? (
                  <span className="min-w-0 truncate text-foreground/85" data-testid="concept-pill">
                    {c.name} <span className="text-muted-foreground">@{c.peer}</span>
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => void host.openLink(conceptLink(c.ref_id, { open: "tab" }))}
                    className="inline-flex min-w-0 cursor-pointer items-center gap-0.5 text-foreground/85 hover:text-foreground hover:underline"
                    data-testid="concept-pill"
                  >
                    <span className="truncate">{c.name}</span>
                    <ArrowUpRight aria-hidden className="size-3 shrink-0 opacity-60" />
                  </button>
                )}
              </ConceptHoverCard>
              <span className="shrink-0">{c.uses.map((u) => USE_WORDS[u]).join(", ")}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

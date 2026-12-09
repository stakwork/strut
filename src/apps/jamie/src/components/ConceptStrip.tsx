// The Concepts a turn or a job read first, as one quiet line under it (Hive's
// FoldedArtifacts): the book opens "Concepts read" in the artifacts panel,
// each name opens that Concept's page there. A Concept read earlier in the
// conversation, one every run is handed (Orchestrator, Job) and a search hit
// never opened are left out: "Concepts read" has them. So the line shows no
// count: it would not match the panel's, which is the whole conversation's.
import { Fragment } from "react";
import { BookOpen } from "lucide-react";
import { cn } from "@/lib/utils";
import type { RunConcept } from "../lib/types";

export function ConceptStrip({
  concepts,
  onSelect,
  onShowAll,
  className,
}: {
  concepts: readonly RunConcept[];
  onSelect: (refId: string, name: string, peer?: string) => void;
  /** "Concepts read", in the artifacts panel. */
  onShowAll?: () => void;
  className?: string;
}) {
  if (!concepts.length) return null;
  return (
    <p className={cn("flex min-w-0 items-center gap-1.5 px-1 text-xs text-muted-foreground", className)} data-testid="concept-strip">
      {onShowAll ? (
        <button
          type="button"
          onClick={onShowAll}
          aria-label="Concepts read"
          title="Concepts read"
          className="flex shrink-0 cursor-pointer transition-colors hover:text-foreground"
        >
          <BookOpen aria-hidden className="size-3.5" />
        </button>
      ) : (
        <BookOpen aria-hidden className="size-3.5 shrink-0" />
      )}
      <span className="min-w-0 truncate">
        {concepts.map((c, i) => (
          <Fragment key={c.peer ? `@${c.peer}:${c.ref_id}` : c.ref_id}>
            {i > 0 && ", "}
            <button
              type="button"
              onClick={() => onSelect(c.ref_id, c.name, c.peer)}
              data-testid="concept-pill"
              className="cursor-pointer transition-colors hover:text-foreground"
            >
              {c.name}
            </button>
          </Fragment>
        ))}
      </span>
    </p>
  );
}

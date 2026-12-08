// The Concepts a turn or a job read first, as one quiet line under it (Hive's
// FoldedArtifacts; Deliverables' "N more ·" line): the count opens "Concepts
// read" in the artifacts panel, each name opens that Concept's page there.
// A Concept read earlier in the conversation, one every run is handed
// (Orchestrator, Job) and a search hit never opened are left out: "Concepts
// read" has them.
import { Fragment } from "react";
import { BookOpen } from "lucide-react";
import { cn } from "@/lib/utils";
import type { ConceptPill } from "../lib/trace";

export function ConceptStrip({
  concepts,
  onSelect,
  onShowAll,
  className,
}: {
  concepts: readonly ConceptPill[];
  onSelect: (refId: string, name: string, peer?: string) => void;
  /** "Concepts read", in the artifacts panel. */
  onShowAll?: () => void;
  className?: string;
}) {
  if (!concepts.length) return null;
  const count = `${concepts.length} ${concepts.length === 1 ? "Concept" : "Concepts"}`;
  return (
    <p className={cn("flex min-w-0 items-center gap-1.5 px-1 text-xs text-muted-foreground", className)} data-testid="concept-strip">
      <BookOpen aria-hidden className="size-3.5 shrink-0" />
      {onShowAll ? (
        <button type="button" onClick={onShowAll} title="Every Concept this conversation read" className="shrink-0 cursor-pointer transition-colors hover:text-foreground">
          {count}
        </button>
      ) : (
        <span className="shrink-0">{count}</span>
      )}
      <span aria-hidden>·</span>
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

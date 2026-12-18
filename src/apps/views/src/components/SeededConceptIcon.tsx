import { GitBranch } from "lucide-react";
import { cn } from "@/lib/utils";
import { seededConceptTooltip } from "../lib/seeded-concept";

export { seededConceptTooltip };

export interface SeededConceptIconProps {
  /** Render only when true (no-op otherwise). */
  seeded?: boolean;
  /** Repository the seeded Concept comes from (`host/owner/name`), when known. */
  repository?: string | null;
  size?: number;
  className?: string;
}

/** Git-source indicator shown wherever a seeded Concept is rendered, with a
 *  tooltip explaining it is stored and edited in GitHub. */
export function SeededConceptIcon({ seeded, repository, size = 12, className }: SeededConceptIconProps) {
  if (!seeded) return null;
  const tip = seededConceptTooltip(repository);
  return (
    <span
      className={cn("inline-flex shrink-0 items-center text-muted-foreground", className)}
      title={tip}
      aria-label={tip}
      data-testid="seeded-concept-icon"
      data-seeded-repo={repository || undefined}
    >
      <GitBranch size={size} strokeWidth={2} aria-hidden />
    </span>
  );
}

// Compact clickable pill linking a Jamie thread or job card back to its
// Infinite Canvas goal (Initiative, Milestone, or Feature).
import { ArrowUpRight } from "lucide-react";
import { useHost } from "@strut/kit";
import { cn } from "@/lib/utils";
import { canvasGoalLink, goalStatusDot, type GoalCard } from "../lib/goals";

export function GoalPill({ goal, className }: { goal: GoalCard; className?: string }) {
  const host = useHost();
  const dot = goalStatusDot(goal.status, goal.blocked);
  return (
    <button
      type="button"
      onClick={() => void host.openLink(canvasGoalLink(goal.ref_id))}
      title={`${goal.type}: ${goal.title} (${dot.label}) — Open on Infinite Canvas`}
      data-testid="goal-pill"
      data-goal-ref={goal.ref_id}
      data-goal-type={goal.type}
      data-goal-status={goal.blocked ? "blocked" : goal.status}
      className={cn(
        "inline-flex max-w-[200px] shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-border bg-muted/60 px-2 py-0.5 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
    >
      <span className={cn("size-1.5 shrink-0 rounded-full", dot.color)} aria-hidden />
      <span className="truncate">Goal: {goal.title}</span>
      <ArrowUpRight className="size-3 shrink-0 text-muted-foreground" aria-hidden />
    </button>
  );
}

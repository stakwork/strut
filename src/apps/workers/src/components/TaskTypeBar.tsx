// Shared sub-navigation bar for a specific task type: Settings, Answers
// (Tasks/Groups), and Tests — so Answers and Tests live cleanly under each
// task type inside Task Types.
import { cn } from "@/lib/utils";
import { toReviewOf, type Place, type Shown } from "../lib/view";
import type { TaskStats } from "../lib/types";
import { Back, Count } from "./bits";

export function TaskTypeBar(props: {
  type: string;
  active: "settings" | "answers" | "tests";
  hasGroups: boolean;
  shown: Shown;
  stats?: TaskStats | undefined;
  go: (p: Place) => void;
}) {
  const { type, active, hasGroups, shown, stats, go } = props;
  const toReview = shown.review ? (toReviewOf(stats, type) ?? 0) : 0;
  const items: Array<{ id: "settings" | "answers" | "tests"; label: string; to: Place; count?: number }> = [
    { id: "answers", label: "Answers", to: { tab: hasGroups ? "groups" : "tasks", type }, ...(toReview > 0 ? { count: toReview } : {}) },
    { id: "settings", label: "Settings", to: { tab: "types", type } },
    ...(shown.tests ? [{ id: "tests" as const, label: "Tests", to: { tab: "tests" as const, type } }] : []),
  ];

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <Back onClick={() => go({ tab: "types" })}>Task Types</Back>
        <span className="text-muted-foreground">/</span>
        <span className="text-base font-semibold">{type}</span>
      </div>
      <div className="flex flex-wrap gap-1 border-b" role="tablist" aria-label={`${type} sections`}>
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={item.id === active}
            onClick={() => go(item.to)}
            className={cn(
              "-mb-px inline-flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm font-medium transition-colors",
              item.id === active ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {item.label}
            {item.count !== undefined && item.count > 0 && <Count n={item.count} label={`${item.count} to review`} />}
          </button>
        ))}
      </div>
    </div>
  );
}

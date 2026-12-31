// "Keep as a test", at the foot of an opened job that is done: the job's
// request becomes a test case on every rule of the pages it used
// (knowledge/keep-job), run again — seeing the server as it was when it was
// asked — whenever a change to one of those pages is tested. It runs nothing
// and spends nothing. An admin may also say what it should have done: that
// sentence becomes a rule on the page, with this job as its first case.
// Kept is remembered per viewer (`app/state`); keeping again adds nothing.
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { FlaskConical } from "lucide-react";
import { useAppState, useStrutClient } from "@strut/kit";
import { cn } from "@/lib/utils";
import { keptLine, keepPages, rulePage, type Kept } from "../lib/keep";
import { useConversationList } from "../hooks";
import type { JobView } from "../lib/types";
import { useOpenInJamie, useReadOnly } from "../viewer";
import { errorText } from "./bits";

export function KeepAsTest({ job, view, running }: { job: string; view: JobView | undefined; running: boolean }) {
  const client = useStrutClient();
  // Not another app's page either: it keeps nothing of what Jamie learns.
  const readOnly = !!useOpenInJamie() || useReadOnly();
  const admin = !!useConversationList({}).data?.admin;
  const [kept, setKept] = useAppState<Kept | null>(`kept-test:${job}`, null);
  const [open, setOpen] = useState(false);
  const [rule, setRule] = useState("");
  const pages = keepPages(view);
  const [page, setPage] = useState<string | undefined>(undefined);
  const keep = useMutation({
    mutationFn: () => {
      const text = rule.trim();
      const on = page ?? rulePage(pages);
      return client.run<Kept>("knowledge/keep-job", { job, concepts: pages, ...(admin && text && on ? { rule: { concept: on, text } } : {}) });
    },
    onSuccess: (r) => {
      setKept({ pages: r.pages, ...(r.rule ? { rule: r.rule } : {}) });
      setOpen(false);
    },
  });
  // A test's own job, one still working, or one with no page to test it by is never kept.
  if (readOnly || running || !pages.length || view?.artifacts?.some((a) => a.kind === "test")) return null;
  if (kept) {
    return (
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground" data-testid="keep-kept">
        <FlaskConical className="size-3 shrink-0" />
        {keptLine(kept)}
      </p>
    );
  }
  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground hover:underline"
        data-testid="keep-open"
        title="Run this request again whenever a change to the pages it used is tested"
      >
        <FlaskConical className="size-3" />
        Keep as a test
      </button>
    );
  }
  const field = "w-full rounded-md border bg-background px-2 py-1 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
  return (
    <div className="space-y-2 rounded-md border p-2.5" data-testid="keep-form">
      <p className="text-xs text-muted-foreground">
        Its request runs again, as things were when it was asked, whenever a change to {pages.length === 1 ? pages[0] : `${pages.slice(0, -1).join(", ")} or ${pages.at(-1)}`} is tested.
      </p>
      {admin && (
        <>
          <input
            value={rule}
            onChange={(e) => setRule(e.target.value)}
            placeholder="What should it have done? (optional)"
            className={field}
            data-testid="keep-rule"
          />
          {rule.trim() && pages.length > 1 && (
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              A rule on
              <select value={page ?? rulePage(pages)} onChange={(e) => setPage(e.target.value)} className={cn(field, "w-auto")} data-testid="keep-page">
                {pages.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </label>
          )}
        </>
      )}
      <div className="flex items-center gap-2">
        <button type="button" disabled={keep.isPending} onClick={() => keep.mutate()} className="inline-flex items-center rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50" data-testid="keep-go">
          {keep.isPending ? "Keeping…" : "Keep"}
        </button>
        <button type="button" onClick={() => setOpen(false)} className="text-xs text-muted-foreground hover:text-foreground">
          Cancel
        </button>
      </div>
      {keep.isError && <p className="text-xs text-amber-700 dark:text-amber-300">{errorText(keep.error)}</p>}
    </div>
  );
}

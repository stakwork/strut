// Who may sign in to what this server shares: one card for the whole server,
// closed to a line.
import { useState } from "react";
import { SlidersHorizontal } from "lucide-react";
import { SIGN_IN_METHODS, VISITOR_DEFAULT_LIMITS, setSignIn, setVisitorKey, setVisitorLimit, visitorsLine, visitorsOf, type SellingSurface } from "@strut/kit/folds";
import { cn } from "@/lib/utils";
import { NumberBox } from "./NumberBox";
import { Toggle } from "./WorkflowRow";

export function Visitors(props: { draft: SellingSurface; edit: (fn: (s: SellingSurface) => SellingSurface) => void }) {
  const [open, setOpen] = useState(false);
  const v = visitorsOf(props.draft);
  return (
    <div className="rounded-xl border bg-card px-5 py-3.5">
      <div className="flex items-center justify-between gap-3 text-sm">
        <span>
          <span className="font-medium">Visitors</span> <span className="text-muted-foreground">· {visitorsLine(props.draft)}</span>
        </span>
        <button
          type="button"
          title="Visitor settings"
          aria-label="Visitor settings"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className={cn("grid size-9 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground", open && "bg-primary/10 text-primary")}
        >
          <SlidersHorizontal className="size-4" />
        </button>
      </div>
      {open && (
        <div className="mt-3.5 grid gap-6 rounded-lg bg-muted/60 p-4 md:grid-cols-[1.4fr_1fr]">
          <div className="flex flex-col gap-2.5">
            <h4 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">How visitors sign in</h4>
            {SIGN_IN_METHODS.map((m) => (
              <label key={m.method} className="flex items-start gap-2.5 text-sm">
                <input
                  type="checkbox"
                  className="mt-1 accent-primary"
                  checked={v.signIn.includes(m.method)}
                  onChange={(e) => props.edit((s) => setSignIn(s, m.method, e.target.checked))}
                />
                <span>
                  {m.label}
                  {m.note && <span className="block text-xs text-muted-foreground">{m.note}</span>}
                </span>
              </label>
            ))}
          </div>
          <div className="flex flex-col gap-3">
            <h4 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Each visitor, per day</h4>
            <label className="flex flex-col gap-1 text-sm font-medium">
              Runs
              <NumberBox label="Runs a day" suffix="a day" placeholder={String(VISITOR_DEFAULT_LIMITS.launchesPerDay)} value={v.limits?.launchesPerDay} onValue={(n) => props.edit((s) => setVisitorLimit(s, "launchesPerDay", n))} />
            </label>
            <label className="flex flex-col gap-1 text-sm font-medium">
              Saves
              <NumberBox label="Saves a day" suffix="a day" placeholder={String(VISITOR_DEFAULT_LIMITS.writesPerDay)} value={v.limits?.writesPerDay} onValue={(n) => props.edit((s) => setVisitorLimit(s, "writesPerDay", n))} />
            </label>
            {v.signIn.length > 0 && (
              <Toggle
                label="A separate identity per domain"
                hint="Privacy: visitors can't be followed across your domains."
                checked={v.visitorKey === "domain"}
                onChange={(on) => props.edit((s) => setVisitorKey(s, on))}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// "Make a workflow public": a workflow picked from this server's, read for
// what it reaches first. One that acts or runs code is added only after the
// admin reads that strangers will run it.
import { useState } from "react";
import { Loader2, Plus } from "lucide-react";
import { useStrutClient } from "@strut/kit";
import type { SellingItemInfo } from "@strut/kit/folds";
import { Button } from "@/components/ui/button";
import type { WorkflowChoice } from "../lib/types";

export function AddWorkflow(props: { choices: WorkflowChoice[]; onAdd: (name: string, info: SellingItemInfo) => void }) {
  const client = useStrutClient();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState<string>();
  const [asking, setAsking] = useState<{ name: string; info: SellingItemInfo }>();
  const [error, setError] = useState<string>();
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = props.choices.filter((c) => words.every((w) => `${c.name} ${c.description ?? ""}`.toLowerCase().includes(w))).slice(0, 12);

  const pick = async (name: string) => {
    setError(undefined);
    setBusy(name);
    try {
      const info = await client.run<SellingItemInfo>("selling/item", { workflow: name });
      if (info.can.acts || info.can.code) setAsking({ name, info });
      else done(name, info);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(undefined);
    }
  };
  const done = (name: string, info: SellingItemInfo) => {
    props.onAdd(name, info);
    setAsking(undefined);
    setQ("");
  };

  return (
    <div>
      <div className="px-5 py-3">
        <Button variant="ghost" onClick={() => setOpen(!open)} aria-expanded={open}>
          <Plus /> Make a workflow public
        </Button>
      </div>
      {open && (
        <div className="flex flex-col gap-1 px-5 pb-4">
          <input
            autoFocus
            className="h-10 rounded-lg border border-input bg-background px-3 text-sm outline-none placeholder:text-muted-foreground focus:border-ring"
            placeholder="Find a workflow…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          {error && <p className="px-3 pt-1 text-sm text-destructive">{error}</p>}
          {shown.length === 0 && <p className="px-3 pt-2 text-sm text-muted-foreground">{props.choices.length ? "No workflow matches." : "Every workflow here is public already."}</p>}
          {shown.map((c) => (
            <div key={c.name} className="flex items-center justify-between gap-3 rounded-md px-3 py-2 hover:bg-muted/60">
              <span className="min-w-0 text-sm">
                <span className="block truncate">
                  <span className="font-mono">{c.name}</span>
                  {c.description && <span className="text-muted-foreground"> · {c.description}</span>}
                </span>
                {asking?.name === c.name && (
                  <span className="mt-1 block text-xs text-amber-700 dark:text-amber-400">
                    Strangers' runs will {[asking.info.can.acts ? "change things outside the run" : "", asking.info.can.code ? "run code on your server" : ""].filter(Boolean).join(" and ")}.
                  </span>
                )}
              </span>
              {asking?.name === c.name ? (
                <span className="flex shrink-0 gap-1.5">
                  <Button size="sm" variant="ghost" onClick={() => setAsking(undefined)}>
                    Cancel
                  </Button>
                  <Button size="sm" onClick={() => done(c.name, asking.info)}>
                    Add anyway
                  </Button>
                </span>
              ) : (
                <Button size="sm" variant="outline" disabled={!!busy} onClick={() => void pick(c.name)}>
                  {busy === c.name ? <Loader2 className="animate-spin" /> : "Add"}
                </Button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

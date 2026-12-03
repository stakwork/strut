// The apps anyone may open: each with the link to hand out, and "Make an
// app public", which says first what else comes into view with it. A link
// is the server's (`selling/apps`), so an app added here has one once saved.
import { useState } from "react";
import { Check, Copy, Loader2, Plus, X } from "lucide-react";
import { useStrutClient } from "@strut/kit";
import { addApp, appBrings, removeApp, type SellingAppNeeds, type SellingSurface } from "@strut/kit/folds";
import { Button } from "@/components/ui/button";
import type { AppChoice } from "../lib/types";

type Edit = (fn: (s: SellingSurface) => SellingSurface) => void;

export function Apps(props: { draft: SellingSurface; saved?: SellingSurface; choices: AppChoice[]; missing: Set<string>; edit: Edit }) {
  const apps = props.draft.apps ?? [];
  const known = new Map(props.choices.map((c) => [c.name, c]));
  const saved = new Set((props.saved?.apps ?? []).map((a) => a.name));
  return (
    <section className="mt-3 flex flex-col gap-3">
      <h2 className="text-xs font-semibold tracking-wider text-muted-foreground uppercase sm:text-sm">Public apps</h2>
      <p className="text-sm text-muted-foreground">Anyone with the link can open these.</p>
      <div className="divide-y rounded-xl border bg-card">
        {apps.length === 0 && <p className="px-5 py-4 text-sm text-muted-foreground">No app is public yet.</p>}
        {apps.map((a) => {
          const app = known.get(a.name);
          const link = saved.has(a.name) ? app?.link : undefined;
          return (
            <div key={a.name} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-4">
              <div className="min-w-48 flex-1">
                <div className="text-sm">
                  <span className="font-medium">{app?.title ?? a.name}</span>
                  {app && app.title !== a.name && <span className="ml-2 font-mono text-xs text-muted-foreground">{a.name}</span>}
                  {props.missing.has(a.name) && <span className="ml-2 text-xs text-amber-700 dark:text-amber-400">not on this server</span>}
                </div>
                {link && (
                  <div className="truncate font-mono text-xs text-muted-foreground select-all" title={link}>
                    {link}
                  </div>
                )}
                {!saved.has(a.name) && <div className="text-xs text-muted-foreground">Save to get its link.</div>}
              </div>
              <div className="flex items-center gap-1.5">
                {link && <CopyLink text={link} />}
                <button
                  type="button"
                  title="Make private"
                  aria-label={`Make ${a.name} private`}
                  onClick={() => props.edit((s) => removeApp(s, a.name))}
                  className="grid size-9 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <X className="size-4" />
                </button>
              </div>
            </div>
          );
        })}
        <AddApp choices={props.choices.filter((c) => !c.admin && !apps.some((a) => a.name === c.name))} onAdd={(needs) => props.edit((s) => addApp(s, needs))} />
      </div>
    </section>
  );
}

/** Text onto the clipboard. A framed page may be denied the clipboard API,
 *  so a selected textarea and `copy` is the fallback, which a click allows. */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    try {
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      area.remove();
    }
  }
}

function CopyLink(props: { text: string }) {
  const [state, setState] = useState<"copied" | "refused">();
  return (
    <Button
      size="sm"
      variant="outline"
      onClick={() =>
        void copyText(props.text).then((ok) => {
          setState(ok ? "copied" : "refused");
          setTimeout(() => setState(undefined), 2000);
        })
      }
    >
      {state === "copied" ? <Check /> : <Copy />}
      {state === "copied" ? "Copied" : state === "refused" ? "Select it to copy" : "Copy link"}
    </Button>
  );
}

function AddApp(props: { choices: AppChoice[]; onAdd: (needs: SellingAppNeeds) => void }) {
  const client = useStrutClient();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState<string>();
  const [asking, setAsking] = useState<{ name: string; needs: SellingAppNeeds }>();
  const [error, setError] = useState<string>();
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  // This server's own apps before the ones strut ships.
  const shipped = (c: AppChoice) => (c.name.startsWith("strut/") ? 1 : 0);
  const shown = props.choices
    .filter((c) => words.every((w) => `${c.name} ${c.title} ${c.description ?? ""}`.toLowerCase().includes(w)))
    .sort((a, b) => shipped(a) - shipped(b))
    .slice(0, 12);

  const pick = async (name: string) => {
    setError(undefined);
    setBusy(name);
    try {
      const needs = await client.run<SellingAppNeeds>("selling/app", { app: name });
      if (appBrings(needs).length) setAsking({ name, needs });
      else done(needs);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(undefined);
    }
  };
  const done = (needs: SellingAppNeeds) => {
    props.onAdd(needs);
    setAsking(undefined);
    setQ("");
  };

  return (
    <div>
      <div className="px-5 py-3">
        <Button variant="ghost" onClick={() => setOpen(!open)} aria-expanded={open}>
          <Plus /> Make an app public
        </Button>
      </div>
      {open && (
        <div className="flex flex-col gap-1 px-5 pb-4">
          <input
            autoFocus
            className="h-10 rounded-lg border border-input bg-background px-3 text-sm outline-none placeholder:text-muted-foreground focus:border-ring"
            placeholder="Find an app…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          {error && <p className="px-3 pt-1 text-sm text-destructive">{error}</p>}
          {shown.length === 0 && <p className="px-3 pt-2 text-sm text-muted-foreground">{props.choices.length ? "No app matches." : "Every app here is public already."}</p>}
          {shown.map((c) => (
            <div key={c.name} className="flex items-start justify-between gap-3 rounded-md px-3 py-2 hover:bg-muted/60">
              <div className="min-w-0 text-sm">
                <div className="truncate">
                  {c.title}
                  {c.title !== c.name && <span className="ml-2 font-mono text-xs text-muted-foreground">{c.name}</span>}
                  {c.description && <span className="text-muted-foreground"> · {c.description}</span>}
                </div>
                {asking?.name === c.name && (
                  <div className="mt-1 text-xs text-amber-700 dark:text-amber-400">
                    Anyone will also see:
                    <ul className="mt-0.5 list-disc pl-4">
                      {appBrings(asking.needs).map((line) => (
                        <li key={line}>{line}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
              {asking?.name === c.name ? (
                <span className="flex shrink-0 gap-1.5">
                  <Button size="sm" variant="ghost" onClick={() => setAsking(undefined)}>
                    Cancel
                  </Button>
                  <Button size="sm" onClick={() => done(asking.needs)}>
                    Add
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

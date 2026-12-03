// strut/selling (plans/paid-runs.md §2, specs/API.md §14.14): what anyone
// may run on this server and for how much, for an ADMIN — a page a host
// frames (Stadeum's Publishing page) without anyone opening strut's UI. Each
// public workflow shows its price per run and nothing else; ⇄ adds a charge
// for usage, the sliders open every other setting, the switch makes it
// public. The apps anyone may open are a list of their own, each with its
// link. Who may sign in is one card under the lists. Edits gather in a
// draft of the public view's record, saved whole (`selling/save`, PUT
// /public-view), so nothing changes until Save. Reads go through
// `selling/*` and `earnings/*`, which answer only strut's own page shown to
// an admin.
import { useEffect, useState } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, Loader2 } from "lucide-react";
import { useStrutClient } from "@strut/kit";
import { newItemDefaults, runnableOf, sameSurface, sellingRows, setPublic, type SellingItemInfo, type SellingSurface } from "@strut/kit/folds";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { monthStart, rowFor, type AppChoice, type EarningsByItem, type PublicView, type WalletInfo, type WorkflowChoice } from "./lib/types";
import { WorkflowRow } from "./components/WorkflowRow";
import { Visitors } from "./components/Visitors";
import { AddWorkflow } from "./components/AddWorkflow";
import { Apps } from "./components/Apps";

export default function App() {
  const client = useStrutClient();
  const qc = useQueryClient();
  const view = useQuery({ queryKey: ["selling", "view"], queryFn: () => client.run<PublicView>("selling/view", {}) });
  const workflows = useQuery({ queryKey: ["selling", "workflows"], queryFn: () => client.run<{ workflows: WorkflowChoice[] }>("selling/workflows", {}) });
  const apps = useQuery({ queryKey: ["selling", "apps"], queryFn: () => client.run<{ apps: AppChoice[] }>("selling/apps", {}) });
  const wallet = useQuery({ queryKey: ["selling", "wallet"], queryFn: () => client.run<WalletInfo>("earnings/wallet", {}) });
  const month = useQuery({ queryKey: ["selling", "month"], queryFn: () => client.run<EarningsByItem>("earnings/read", { by: "item", from: monthStart() }) });
  const all = useQuery({ queryKey: ["selling", "all"], queryFn: () => client.run<EarningsByItem>("earnings/read", { by: "item" }) });

  const saved = view.data?.surface;
  const [draft, setDraft] = useState<SellingSurface>();
  const [rows, setRows] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [added, setAdded] = useState<Record<string, SellingItemInfo>>({});
  useEffect(() => {
    if (saved && !draft) {
      setDraft(saved);
      setRows(sellingRows(saved));
    }
  }, [saved, draft]);

  const shown = draft ? sellingRows(draft, rows) : [];
  const infos = useQueries({
    queries: shown.map((name) => ({
      queryKey: ["selling", "item", name],
      queryFn: () => client.run<SellingItemInfo>("selling/item", { workflow: name }),
      initialData: added[name],
      retry: false,
    })),
  });
  const descriptions = new Map((workflows.data?.workflows ?? []).map((w) => [w.name, w.description]));
  const missing = new Set(view.data?.missing?.workflows ?? []);
  const dirty = !!draft && !!saved && !sameSurface(draft, saved);
  const edit = (fn: (s: SellingSurface) => SellingSurface) => {
    setSaveError(undefined);
    setDraft((d) => (d ? fn(d) : d));
  };
  const save = async () => {
    if (!draft) return;
    setSaving(true);
    setSaveError(undefined);
    try {
      const r = await client.run<PublicView>("selling/save", { surface: draft });
      qc.setQueryData(["selling", "view"], r);
      setDraft(r.surface);
      setRows(sellingRows(r.surface));
      void qc.invalidateQueries({ queryKey: ["selling"], predicate: (q) => q.queryKey[1] !== "view" });
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };
  const discard = () => {
    if (!saved) return;
    setDraft(saved);
    setRows(sellingRows(saved));
    setSaveError(undefined);
  };
  const error = view.error ?? workflows.error ?? apps.error;
  const receives = wallet.data?.receive || wallet.data?.host;

  return (
    <div className="mx-auto flex min-h-screen max-w-5xl flex-col gap-3 bg-background p-4 pb-28 text-foreground sm:p-6 sm:pb-28">
      <header className="flex flex-wrap items-baseline justify-between gap-3">
        <h1 className="text-xs font-semibold tracking-wider text-muted-foreground uppercase sm:text-sm">Public workflows</h1>
        {wallet.data && (
          <span className={cn("inline-flex items-center gap-1.5 text-sm", receives ? "text-emerald-700 dark:text-emerald-400" : "text-amber-700 dark:text-amber-400")}>
            <span aria-hidden className={cn("inline-block size-[7px] rounded-full", receives ? "bg-current" : "border-[1.5px] border-current")} />
            {receives ? "Paid into your wallet" : "No wallet yet: set one up on Earnings to charge"}
          </span>
        )}
      </header>
      <p className="text-sm text-muted-foreground">Anyone can run these on your server and pay per run. Leave the price empty to make one free.</p>

      {error && (
        <div className="flex items-start gap-2 rounded-md border border-destructive/40 p-3 text-sm text-destructive">
          <AlertCircle className="mt-0.5 size-4 shrink-0" />
          <span>{error instanceof Error ? error.message : String(error)}</span>
        </div>
      )}
      {!draft && !error && (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" /> Reading what is public…
        </div>
      )}

      {draft && (
        <>
          <div className="divide-y rounded-xl border bg-card">
            {shown.length === 0 && <p className="px-5 py-4 text-sm text-muted-foreground">No workflow is public yet.</p>}
            {shown.map((name, i) => {
              const q = infos[i];
              return (
                <WorkflowRow
                  key={name}
                  name={name}
                  description={descriptions.get(name)}
                  draft={draft}
                  info={q?.data}
                  infoError={q?.error ? (q.error instanceof Error ? q.error.message : String(q.error)) : undefined}
                  missing={missing.has(name)}
                  month={rowFor(month.data, name)}
                  all={rowFor(all.data, name)}
                  edit={edit}
                  onPublic={(on) => edit((s) => setPublic(s, name, on, runnableOf(saved ?? s, name) ?? newItemDefaults(q?.data)))}
                />
              );
            })}
            <AddWorkflow
              choices={(workflows.data?.workflows ?? []).filter((w) => !shown.includes(w.name))}
              onAdd={(name, info) => {
                setAdded((a) => ({ ...a, [name]: info }));
                setRows((r) => [...sellingRows(draft, r), name]);
                edit((s) => setPublic(s, name, true, newItemDefaults(info)));
              }}
            />
          </div>
          <Apps draft={draft} saved={saved} choices={apps.data?.apps ?? []} missing={new Set(view.data?.missing?.apps ?? [])} edit={edit} />
          <Visitors draft={draft} edit={edit} />
        </>
      )}

      {dirty && (
        <div className="pointer-events-none fixed inset-x-0 bottom-5 flex justify-center px-4">
          <div className="pointer-events-auto flex max-w-full flex-wrap items-center gap-2 rounded-xl bg-foreground py-2 pr-2 pl-4 text-sm text-background shadow-lg">
            <span className={cn("min-w-0", saveError && "text-red-300")}>{saveError ?? "Unsaved changes"}</span>
            <Button variant="ghost" size="sm" className="text-background/80 hover:bg-background/10 hover:text-background" disabled={saving} onClick={discard}>
              Discard
            </Button>
            <Button size="sm" variant="secondary" disabled={saving} onClick={() => void save()}>
              {saving ? "Saving…" : "Save"}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

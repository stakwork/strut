// One workflow: its price per run up front, ⇄ for price + usage, the
// settings behind the sliders, and whether anyone may run it.
import { useState, type ReactNode } from "react";
import { ArrowLeftRight, SlidersHorizontal } from "lucide-react";
import { fmtUsd } from "@strut/kit/folds";
import {
  canWords,
  hasHiddenSettings,
  isPricedItem,
  reserveUsd,
  runnableOf,
  sellingHints,
  setAttachments,
  setPrice,
  setResults,
  setShown,
  setUsage,
  shownOf,
  usesUsage,
  type SellingItemInfo,
  type SellingSurface,
} from "@strut/kit/folds";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import type { EarningsRow } from "../lib/types";
import { NumberBox } from "./NumberBox";

type Edit = (fn: (s: SellingSurface) => SellingSurface) => void;

export function WorkflowRow(props: {
  name: string;
  description?: string;
  draft: SellingSurface;
  info?: SellingItemInfo;
  infoError?: string;
  missing: boolean;
  month?: EarningsRow;
  all?: EarningsRow;
  edit: Edit;
  onPublic: (on: boolean) => void;
}) {
  const { name, draft, info, edit } = props;
  const item = runnableOf(draft, name);
  const shown = shownOf(draft, name);
  const hints = item ? sellingHints(item, info) : [];
  const [open, setOpen] = useState(false);
  const dot = hasHiddenSettings(draft, name) && !open;
  const usage = usesUsage(item);
  const ifItem = (fn: (s: SellingSurface) => SellingSurface) => edit((s) => (runnableOf(s, name) ? fn(s) : s));

  return (
    <div className={cn("flex flex-col gap-3 px-5 py-4", !item && "bg-muted/30")}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <div className={cn("min-w-48 flex-1", !item && "opacity-60")}>
          <div className="font-mono text-sm">
            {name}
            {props.missing && <span className="ml-2 font-sans text-xs text-amber-700 dark:text-amber-400">not on this server</span>}
          </div>
          {props.description && <div className="truncate text-sm text-muted-foreground">{props.description}</div>}
          <Meta item={item} month={props.month} />
        </div>
        <div className="flex items-center gap-1.5">
          {item && (
            <span className="flex h-10 items-center gap-0.5 rounded-lg border border-input bg-background pr-1 pl-3 text-sm focus-within:border-ring">
              <span className="text-muted-foreground">$</span>
              <PriceInput label="Price per run" decimals={2} value={item.base} placeholder={usage ? "0" : "Free"} onValue={(n) => ifItem((s) => setPrice(s, name, "base", n))} />
              {usage ? (
                <>
                  <span className="px-1 text-xs text-muted-foreground">+</span>
                  <PriceInput label="Usage markup" value={item.markup} className="w-8 text-right" onValue={(n) => ifItem((s) => setPrice(s, name, "markup", n))} />
                  <span className="pr-1 text-xs whitespace-nowrap text-muted-foreground">× usage</span>
                </>
              ) : (
                <span className="pr-1 text-xs whitespace-nowrap text-muted-foreground">/ run</span>
              )}
              <IconButton
                label={usage ? "Flat price only" : "Also charge for usage"}
                on={usage}
                onClick={() => ifItem((s) => setUsage(s, name, !usage, info?.costs.highest))}
              >
                <ArrowLeftRight className="size-3.5" />
              </IconButton>
            </span>
          )}
          <IconButton label="All settings" on={open} dot={dot} big onClick={() => setOpen(!open)} expanded={open}>
            <SlidersHorizontal className="size-4" />
          </IconButton>
          <Switch className="ml-1.5" checked={!!item} onCheckedChange={props.onPublic} aria-label={item ? `${name} is public` : `${name} is private`} title={item ? "Public: anyone may run it" : "Private"} />
        </div>
      </div>
      {hints.length > 0 && (
        <ul className="flex flex-col gap-0.5 text-sm text-amber-700 dark:text-amber-400">
          {hints.map((h) => (
            <li key={h}>{h}</li>
          ))}
        </ul>
      )}
      {props.infoError && <p className="text-sm text-destructive">{props.infoError}</p>}

      {open && (
        <div className="rounded-lg bg-muted/60 p-4">
          <div className="grid gap-6 md:grid-cols-3">
            <Group title="Price">
              {item ? (
                <>
                  <Field label="Price per run">
                    <NumberBox label="Price per run" prefix="$" decimals={2} placeholder="0.00" value={item.base} onValue={(n) => ifItem((s) => setPrice(s, name, "base", n))} />
                  </Field>
                  <Field label="Usage markup" aside="optional" hint="1 charges exactly the cost; 1.5 adds 50%.">
                    <NumberBox label="Usage markup" placeholder="none" suffix="× what the run cost" value={item.markup} onValue={(n) => ifItem((s) => setPrice(s, name, "markup", n))} />
                  </Field>
                  <Field
                    label="Most one run may spend"
                    hint={`Needed with a markup.${info?.costs.measured ? ` Your runs here, last ${info.costs.days} days: ${info.costs.runs} · avg ${fmtUsd(info.costs.average)} · max ${fmtUsd(info.costs.highest)}.` : ""}`}
                  >
                    <NumberBox label="Most one run may spend" prefix="$" decimals={2} placeholder={usage ? "required" : "no limit"} value={item.capUsd} onValue={(n) => ifItem((s) => setPrice(s, name, "capUsd", n))} />
                  </Field>
                  <p className="rounded-md border bg-background px-3 py-2 text-xs text-muted-foreground">
                    {isPricedItem(item)
                      ? `A buyer needs ${fmtUsd(reserveUsd(item))} of credit to start a run. What isn't charged stays theirs.`
                      : "Free: anyone may run it and you carry what it costs."}
                  </p>
                </>
              ) : (
                <p className="text-sm text-muted-foreground">Make it public to set a price.</p>
              )}
            </Group>
            <Group title="Limits">
              {item && (
                <Field label="Most you cover in a day" hint="Your spend on strangers' runs per UTC day. A free workflow that calls a model needs one.">
                  <NumberBox label="Most you cover in a day" prefix="$" decimals={2} placeholder="no limit" value={item.dailyCapUsd} onValue={(n) => ifItem((s) => setPrice(s, name, "dailyCapUsd", n))} />
                </Field>
              )}
              <h4 className="mt-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">Buyers get</h4>
              {item && (
                <>
                  <Field label="Back from a run">
                    <span className="inline-flex w-fit rounded-md border bg-background p-0.5">
                      {(["output", "run"] as const).map((r) => (
                        <button
                          key={r}
                          type="button"
                          aria-pressed={(item.results ?? "output") === r}
                          className={cn("h-7 rounded px-2.5 text-xs", (item.results ?? "output") === r ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground")}
                          onClick={() => ifItem((s) => setResults(s, name, r))}
                        >
                          {r === "output" ? "Its output" : "The whole run"}
                        </button>
                      ))}
                    </span>
                  </Field>
                  <Toggle label="Can attach files" hint="Up to 10, 15 MB together." checked={item.attachments === true} onChange={(on) => ifItem((s) => setAttachments(s, name, on))} />
                </>
              )}
            </Group>
            <Group title="Anyone can see">
              <Toggle label="How it's built" hint="Its steps and versions." checked={shown.definition} onChange={(on) => edit((s) => setShown(s, name, "definition", on))} />
              <Toggle label="Its past runs" hint="Inputs, outputs, transcripts and files, whole." checked={shown.runs} onChange={(on) => edit((s) => setShown(s, name, "runs", on))} />
            </Group>
          </div>
          <div className="mt-3 flex flex-wrap justify-between gap-3 border-t pt-3 text-xs text-muted-foreground">
            <span className="flex flex-wrap items-center gap-1">
              Running it
              {info ? (
                canWords(info.can).map((w) => (
                  <span key={w} className={cn("rounded-full border bg-background px-2 py-0.5", w !== "calls a model" && w !== "only reads" && "text-amber-700 dark:text-amber-400")}>
                    {w}
                  </span>
                ))
              ) : (
                <span>…</span>
              )}
            </span>
            {props.all && props.all.calls > 0 && (
              <span>
                All time: <b className="font-medium text-foreground">{props.all.calls}</b> runs · {props.all.failed} failed · earned {fmtUsd(props.all.earned)} · cost {fmtUsd(props.all.cost)} · margin{" "}
                {fmtUsd(props.all.margin)}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** The line under the name: this month's runs and earnings, or what a free one costs you. */
function Meta(props: { item: ReturnType<typeof runnableOf>; month?: EarningsRow }) {
  const { item, month } = props;
  const parts: ReactNode[] = [];
  if (!item) parts.push("Private: only your team can run it");
  else {
    if (!isPricedItem(item)) parts.push(item.dailyCapUsd !== undefined ? `Free · you cover up to ${fmtUsd(item.dailyCapUsd)} a day` : "Free");
    parts.push(`${month?.calls ?? 0} runs this month`);
    if (isPricedItem(item)) parts.push(`${fmtUsd(month?.earned ?? 0)} earned`);
    if (usesUsage(item) && item.capUsd !== undefined) parts.push(`up to ${fmtUsd(item.capUsd)} of usage a run`);
  }
  return (
    <div className="mt-0.5 flex flex-wrap gap-x-3.5 text-xs text-muted-foreground">
      {parts.map((p, i) => (
        <span key={i}>{p}</span>
      ))}
    </div>
  );
}

function PriceInput(props: { label: string; value: number | undefined; placeholder?: string; className?: string; decimals?: number; onValue: (n: number | undefined) => void }) {
  return (
    <NumberBox
      label={props.label}
      decimals={props.decimals}
      value={props.value}
      placeholder={props.placeholder}
      onValue={props.onValue}
      className="h-auto border-0 bg-transparent px-0.5 focus-within:border-0"
      inputClassName={props.className ?? "w-12"}
    />
  );
}

function IconButton(props: { label: string; on?: boolean; dot?: boolean; big?: boolean; expanded?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      title={props.label}
      aria-label={props.label}
      aria-pressed={props.expanded === undefined ? !!props.on : undefined}
      aria-expanded={props.expanded}
      onClick={props.onClick}
      className={cn(
        "relative grid place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground",
        props.big ? "size-9" : "size-7",
        props.on && "bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary",
      )}
    >
      {props.children}
      {props.dot && <span className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-primary ring-2 ring-background" aria-hidden />}
    </button>
  );
}

function Group(props: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-3">
      <h4 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">{props.title}</h4>
      {props.children}
    </div>
  );
}

function Field(props: { label: string; aside?: string; hint?: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-sm font-medium">
        {props.label}
        {props.aside && <span className="font-normal text-muted-foreground"> · {props.aside}</span>}
      </span>
      {props.children}
      {props.hint && <span className="text-xs text-muted-foreground">{props.hint}</span>}
    </label>
  );
}

export function Toggle(props: { label: string; hint?: string; checked: boolean; onChange: (on: boolean) => void }) {
  return (
    <div className="flex items-start justify-between gap-3">
      <span className="text-sm font-medium">
        {props.label}
        {props.hint && <span className="block text-xs font-normal text-muted-foreground">{props.hint}</span>}
      </span>
      <Switch checked={props.checked} onCheckedChange={props.onChange} aria-label={props.label} />
    </div>
  );
}

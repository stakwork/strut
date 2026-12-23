import { useMemo, useState } from "react";
import { cn } from "@/lib/utils";
import { parseUnifiedDiff, type ParsedDiffRow } from "../lib/proposals";
import type { CardField } from "../lib/types";
import { Markdown } from "./Markdown";

type ViewMode = "unified" | "split" | "full";

function pairRows(rows: readonly ParsedDiffRow[]): Array<{ left?: ParsedDiffRow; right?: ParsedDiffRow }> {
  const out: Array<{ left?: ParsedDiffRow; right?: ParsedDiffRow }> = [];
  for (let i = 0; i < rows.length; i++) {
    const cur = rows[i]!;
    if (cur.op === "ctx") {
      out.push({ left: cur, right: cur });
    } else if (cur.op === "del" && rows[i + 1]?.op === "add") {
      out.push({ left: cur, right: rows[i + 1]! });
      i++;
    } else if (cur.op === "del") {
      out.push({ left: cur });
    } else {
      out.push({ right: cur });
    }
  }
  return out;
}

/** Inline diff preview for proposal card fields with `kind: "diff"`. */
export function DiffPreview({
  fields,
  fullTexts,
}: {
  fields: CardField[];
  fullTexts?: Record<string, string>;
}) {
  const [activeIdx, setActiveIdx] = useState(0);
  const [mode, setMode] = useState<ViewMode>("unified");
  const parsed = useMemo(() => fields.map((f) => parseUnifiedDiff(f.value)), [fields]);

  const idx = Math.min(activeIdx, Math.max(0, fields.length - 1));
  const field = fields[idx];
  const diff = parsed[idx];
  if (!field || !diff) return null;

  const fullText = fullTexts?.[field.label];
  const effectiveMode: ViewMode = mode === "full" && !fullText ? "unified" : mode;
  const hasChanges = diff.adds > 0 || diff.dels > 0;

  return (
    <div className="space-y-1.5 pt-1" data-testid="proposal-diff-preview">
      {fields.length > 1 && (
        <div className="flex flex-wrap gap-1" role="tablist" aria-label="Changed Concepts">
          {fields.map((f, i) => {
            const d = parsed[i]!;
            const removedOnly = d.adds === 0 && d.dels > 0;
            return (
              <button
                key={`${f.label}-${i}`}
                type="button"
                role="tab"
                aria-selected={i === idx}
                onClick={() => setActiveIdx(i)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors",
                  i === idx ? "border-foreground/30 bg-muted text-foreground" : "border-border bg-muted/30 text-muted-foreground hover:text-foreground",
                )}
              >
                <span className={cn("size-1.5 rounded-full", removedOnly ? "bg-rose-500" : "bg-amber-500")} />
                <span>{f.label}</span>
                {(d.adds > 0 || d.dels > 0) && (
                  <span className="inline-flex items-center gap-1 font-mono text-[10px]">
                    {d.adds > 0 && <span className="text-emerald-600 dark:text-emerald-400">+{d.adds}</span>}
                    {d.dels > 0 && <span className="text-rose-600 dark:text-rose-400">−{d.dels}</span>}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      <div className="overflow-hidden rounded-md border bg-muted/20">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/40 px-2.5 py-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="text-xs font-medium text-foreground">{field.label}</span>
            {diff.section && (
              <span className="max-w-[220px] truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                {diff.section}
              </span>
            )}
            {hasChanges && (
              <span className="inline-flex items-center gap-1 font-mono text-[10px] font-medium">
                {diff.adds > 0 && <span className="text-emerald-600 dark:text-emerald-400">+{diff.adds}</span>}
                {diff.dels > 0 && <span className="text-rose-600 dark:text-rose-400">−{diff.dels}</span>}
              </span>
            )}
          </div>
          <div className="inline-flex items-center rounded border bg-background/60 p-0.5 text-[10px]" role="tablist" aria-label="Diff view mode">
            {(["unified", "split", ...(fullText ? (["full"] as const) : [])] as const).map((m) => (
              <button
                key={m}
                type="button"
                role="tab"
                aria-selected={effectiveMode === m}
                onClick={() => setMode(m)}
                className={cn(
                  "rounded px-1.5 py-0.5 font-medium transition-colors",
                  effectiveMode === m ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {m === "unified" ? "Unified" : m === "split" ? "Side-by-side" : "Full Concept"}
              </button>
            ))}
          </div>
        </div>

        {effectiveMode === "full" && fullText ? (
          <div className="max-h-72 overflow-y-auto px-3 py-2">
            <Markdown text={fullText} className="text-xs" />
          </div>
        ) : !hasChanges ? (
          <p className="px-3 py-2 text-xs text-muted-foreground">{field.value}</p>
        ) : effectiveMode === "split" ? (
          <div className="max-h-72 overflow-auto font-mono text-[11px] leading-relaxed">
            <div className="grid grid-cols-2 border-b bg-muted/20 font-sans text-[10px] font-medium text-muted-foreground">
              <div className="border-r px-2 py-1">Before</div>
              <div className="px-2 py-1">After</div>
            </div>
            {diff.hunks.map((hunk, hi) => (
              <div key={hi}>
                {hunk.gapBefore ? (
                  <div className="border-y bg-muted/30 px-2.5 py-0.5 font-sans text-[10px] text-muted-foreground">
                    ⋯ {hunk.gapBefore} unchanged line{hunk.gapBefore === 1 ? "" : "s"}
                  </div>
                ) : null}
                {pairRows(hunk.rows).map((pair, ri) => (
                  <div key={ri} className="grid grid-cols-2">
                    <div
                      className={cn(
                        "grid grid-cols-[2rem_minmax(0,1fr)] border-r px-1 py-0.5",
                        pair.left?.op === "del" && "bg-rose-500/12 text-foreground",
                        !pair.left && "bg-muted/20",
                      )}
                    >
                      <span className="select-none pr-1.5 text-right text-[10px] text-muted-foreground/60">{pair.left?.a ?? ""}</span>
                      <span className="whitespace-pre-wrap break-words">{pair.left?.text || " "}</span>
                    </div>
                    <div
                      className={cn(
                        "grid grid-cols-[2rem_minmax(0,1fr)] px-1 py-0.5",
                        pair.right?.op === "add" && "bg-emerald-500/12 text-foreground",
                        !pair.right && "bg-muted/20",
                      )}
                    >
                      <span className="select-none pr-1.5 text-right text-[10px] text-muted-foreground/60">{pair.right?.b ?? ""}</span>
                      <span className="whitespace-pre-wrap break-words">{pair.right?.text || " "}</span>
                    </div>
                  </div>
                ))}
              </div>
            ))}
          </div>
        ) : (
          <div className="max-h-72 overflow-auto font-mono text-[11px] leading-relaxed">
            {diff.hunks.map((hunk, hi) => (
              <div key={hi}>
                {hunk.gapBefore ? (
                  <div className="border-y bg-muted/30 px-2.5 py-0.5 font-sans text-[10px] text-muted-foreground first:border-t-0">
                    ⋯ {hunk.gapBefore} unchanged line{hunk.gapBefore === 1 ? "" : "s"}
                  </div>
                ) : null}
                {hunk.rows.map((row, ri) => (
                  <div
                    key={ri}
                    className={cn(
                      "grid grid-cols-[2.25rem_1rem_minmax(0,1fr)] border-l-2 py-0.5 pr-2",
                      row.op === "add" && "border-emerald-500 bg-emerald-500/12 text-foreground",
                      row.op === "del" && "border-rose-500 bg-rose-500/12 text-foreground",
                      row.op === "ctx" && "border-transparent text-muted-foreground",
                    )}
                  >
                    <span className="select-none pr-1.5 text-right text-[10px] text-muted-foreground/60">{row.op === "add" ? row.b : row.a}</span>
                    <span
                      className={cn(
                        "select-none text-center font-semibold",
                        row.op === "add" && "text-emerald-600 dark:text-emerald-400",
                        row.op === "del" && "text-rose-600 dark:text-rose-400",
                      )}
                    >
                      {row.op === "add" ? "+" : row.op === "del" ? "−" : ""}
                    </span>
                    <span className="whitespace-pre-wrap break-words">{row.text || " "}</span>
                  </div>
                ))}
              </div>
            ))}
            {diff.truncated && (
              <div className="border-t bg-muted/30 px-2.5 py-1 font-sans text-[10px] text-muted-foreground">
                Diff truncated — switch to Full Concept or open Details to see the complete input.
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

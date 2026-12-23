// Human-readable Span Inspector for TraceTimeline:
// - Docked right pane in Expanded View; clean slide-over sheet in narrow sidebar.
// - Two tabs only: Overview (strictly zero raw JSON) and Raw JSON (optional).
// - No Feedback tab and no Phase 2 "Open in Knowledge" buttons.
// - Full Markdown Concept docs + clickable PARENT_OF Table of Contents children.
// - Interactive branching SVG mini-graph for Walked Concepts via graph/graph-edges.
// - ← Back navigation history button beside × in the header.
import { useEffect, useMemo, useState } from "react";
import { ArrowLeft, ExternalLink, X } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { nodeText, useStrutClient, type AccessedNode } from "@strut/kit";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { clipName, fmtCost, fmtDuration, fmtTokens } from "../../lib/format";
import { EDGES, GET_BATCHED, getEdges, getNodes, useNeighbors, useNode, type GraphNode } from "../../lib/graph";
import { readableText } from "../../lib/readable";
import { ConceptNodeIcon } from "../ConceptNodeIcon";
import { SeededConceptIcon } from "../SeededConceptIcon";
import {
  deriveTelemetry,
  deriveWalkGraph,
  formatOverviewEntries,
  type OverviewEntry,
  type SessionTelemetry,
} from "./inspector-model";
import { inspectorTargetKey, type InspectorTarget } from "./timeline-model";

export interface TraceInspectorProps {
  target: InspectorTarget | null;
  /** "docked" = right split pane (Expanded View); "sheet" = slide-over overlay (narrow sidebar). */
  mode?: "docked" | "sheet";
  /** True when navHistory has at least one previous target to step back to. */
  canGoBack?: boolean;
  onBack?: () => void;
  onClose?: () => void;
  /** Called when clicking a Concept, TOC child, Walk SVG node, or accessed Concept pill. */
  onNavigate?: (target: InspectorTarget) => void;
  className?: string;
}

type InspectorTab = "overview" | "raw";

function SafeMarkdown({ text, className }: { text: string; className?: string }) {
  return (
    <div
      className={cn(
        "min-w-0 text-[13px] leading-relaxed text-foreground [overflow-wrap:anywhere]",
        "[&_a]:text-sky-600 [&_a]:underline dark:[&_a]:text-sky-400",
        "[&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[11.5px]",
        "[&_h1]:mt-3 [&_h1]:text-base [&_h1]:font-semibold [&_h2]:mt-3 [&_h2]:border-b [&_h2]:border-border/70 [&_h2]:pb-1 [&_h2]:text-sm [&_h2]:font-semibold [&_h3]:mt-2.5 [&_h3]:text-[13px] [&_h3]:font-semibold",
        "[&_li]:ml-4 [&_ol]:my-1.5 [&_ol]:list-decimal [&_p]:my-1.5 [&_pre]:my-2 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:bg-muted [&_pre]:p-2.5 [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_ul]:my-1.5 [&_ul]:list-disc",
        className,
      )}
    >
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
    </div>
  );
}

function SectionHeading({ children }: { children: string }) {
  return (
    <h4 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
      {children}
    </h4>
  );
}

function ReadableSection({
  title,
  entries,
  isError = false,
}: {
  title: string;
  entries: readonly OverviewEntry[];
  isError?: boolean;
}) {
  if (entries.length === 0) return null;
  return (
    <section className="min-w-0" data-testid="inspector-readable-section">
      <SectionHeading>{title}</SectionHeading>
      <div
        className={cn(
          "flex flex-col gap-2 rounded-lg border p-3 text-xs",
          isError
            ? "border-destructive/30 bg-destructive/5"
            : "border-border/60 bg-muted/25",
        )}
      >
        {entries.map((entry) => (
          <div key={entry.key} className="flex min-w-0 flex-col gap-0.5">
            <span className="text-[11px] font-semibold text-muted-foreground">{entry.label}</span>
            {entry.kind === "link" && entry.href ? (
              <a
                href={entry.href}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-w-0 items-center gap-1 break-all text-sky-600 hover:underline dark:text-sky-400"
              >
                <span className="truncate">{entry.text ?? entry.href}</span>
                <ExternalLink className="size-3 shrink-0" />
              </a>
            ) : entry.kind === "mono" ? (
              <code className="break-all rounded bg-background/80 px-1.5 py-0.5 font-mono text-[11.5px] text-foreground">
                {entry.text}
              </code>
            ) : entry.kind === "prose" ? (
              <div className="whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-foreground">
                {entry.text}
              </div>
            ) : entry.kind === "chips" && entry.items ? (
              <div className="flex flex-wrap gap-1 pt-0.5">
                {entry.items.map((item, i) => (
                  <span
                    key={i}
                    className="inline-flex max-w-full items-center break-words rounded-full border border-border/80 bg-background px-2 py-0.5 text-[11px] text-foreground"
                  >
                    {item}
                  </span>
                ))}
              </div>
            ) : entry.kind === "bullets" && entry.items ? (
              <ul className="ml-4 list-disc space-y-0.5 text-[12px] text-foreground">
                {entry.items.map((item, i) => (
                  <li key={i} className="break-words">
                    {item}
                  </li>
                ))}
              </ul>
            ) : (
              <span className="break-words text-[12.5px] text-foreground">{entry.text}</span>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

function TelemetryCard({ telemetry }: { telemetry: SessionTelemetry }) {
  const hasCache = telemetry.cacheRead !== undefined && telemetry.freshInput !== undefined;
  const cachePct = telemetry.cachePct ?? 0;
  const hasContext = telemetry.contextUsed !== undefined && telemetry.contextLimit !== undefined;
  const compactionSummary =
    telemetry.compactions.length === 0
      ? "None"
      : telemetry.compactions.length === 1
        ? `1 (${telemetry.compactions[0]!.messages} msgs · ${fmtTokens(telemetry.compactions[0]!.tokens)})`
        : `${telemetry.compactions.length} runs`;

  return (
    <section className="min-w-0" data-testid="inspector-telemetry-card">
      <SectionHeading>Model, Context &amp; Cache</SectionHeading>
      <div className="flex flex-col gap-2 rounded-lg border border-border/70 bg-muted/35 p-2.5 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-foreground">
            {telemetry.model ? <strong className="font-semibold">{telemetry.model}</strong> : <strong className="font-semibold">Model</strong>}
            {telemetry.reasoning ? (
              <span className="text-muted-foreground">
                {" "}· effort: <strong className="font-medium text-foreground">{telemetry.reasoning}</strong>
              </span>
            ) : null}
          </span>
          {hasContext && (
            <span className="tabular-nums text-muted-foreground">
              Context peak:{" "}
              <strong className="font-semibold text-foreground">{fmtTokens(telemetry.contextUsed!)}</strong> /{" "}
              {fmtTokens(telemetry.contextLimit!)} ({telemetry.contextPct}%)
            </span>
          )}
        </div>

        {hasContext && (
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted" title={`Context peak ${telemetry.contextPct}%`}>
            <div
              className={cn(
                "h-full rounded-full transition-all",
                (telemetry.contextPct ?? 0) >= 85
                  ? "bg-amber-500"
                  : "bg-sky-500",
              )}
              style={{ width: `${Math.max(2, telemetry.contextPct ?? 0)}%` }}
            />
          </div>
        )}

        {hasCache && (
          <>
            <div
              className="flex h-2 w-full overflow-hidden rounded-full bg-muted"
              title={`Cache read ${cachePct}% vs fresh input ${100 - cachePct}%`}
            >
              <div className="h-full bg-emerald-500/80" style={{ width: `${cachePct}%` }} />
              <div className="h-full bg-sky-500/65" style={{ width: `${Math.max(0, 100 - cachePct)}%` }} />
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] tabular-nums text-muted-foreground">
              <span>
                Cached: <strong className="font-medium text-foreground">{fmtTokens(telemetry.cacheRead!)}</strong> ({cachePct}%)
              </span>
              <span>
                Fresh input: <strong className="font-medium text-foreground">{fmtTokens(telemetry.freshInput!)}</strong>
              </span>
              {telemetry.outputTokens !== undefined && (
                <span>
                  Output: <strong className="font-medium text-foreground">{fmtTokens(telemetry.outputTokens)}</strong>
                </span>
              )}
              <span>
                Compaction: <strong className="font-medium text-foreground">{compactionSummary}</strong>
              </span>
            </div>
          </>
        )}

        {!hasCache && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
            <span>
              Compaction: <strong className="font-medium text-foreground">{compactionSummary}</strong>
            </span>
          </div>
        )}
      </div>
    </section>
  );
}

function ConceptBody({
  target,
  tab,
  onNavigate,
}: {
  target: Extract<InspectorTarget, { kind: "concept" }>;
  tab: InspectorTab;
  onNavigate?: (t: InspectorTarget) => void;
}) {
  const client = useStrutClient();
  const nodeQuery = useNode(target.refId);
  const childrenQuery = useNeighbors(target.refId, { edgeTypes: ["PARENT_OF"], direction: "forward" });

  const childNeighbors = useMemo(
    () => (childrenQuery.data ?? []).filter((n) => n.direction === "forward" && n.node_type === "Concept"),
    [childrenQuery.data],
  );

  const childIds = useMemo(() => childNeighbors.map((c) => c.ref_id), [childNeighbors]);
  const childDetailsQuery = useQuery({
    queryKey: ["strut", GET_BATCHED, "concept-toc", childIds],
    queryFn: () => getNodes(client, childIds),
    enabled: childIds.length > 0,
    staleTime: 60_000,
  });

  const node = nodeQuery.data;
  const props = node?.properties ?? {};
  const description = typeof props.description === "string" ? props.description.trim() : "";
  const docs = typeof props.docs === "string" ? props.docs.trim() : "";
  const fallbackProse = useMemo(() => (docs ? [] : nodeText(props).prose), [docs, props]);

  if (tab === "raw") {
    return (
      <section className="min-w-0">
        <SectionHeading>Concept Record</SectionHeading>
        <pre className="overflow-x-auto rounded-lg border border-border/70 bg-muted/40 p-2.5 font-mono text-[11px] leading-relaxed text-foreground">
          {JSON.stringify({ target, node: node ?? null, children: childNeighbors }, null, 2)}
        </pre>
      </section>
    );
  }

  return (
    <div className="flex flex-col gap-4" data-testid="inspector-concept-body">
      {target.injected && (
        <section className="min-w-0">
          <SectionHeading>How It Was Injected</SectionHeading>
          <p className="rounded-lg border border-border/70 bg-muted/35 p-2.5 text-xs leading-relaxed text-muted-foreground">
            Injected into the prompt during setup
            {typeof target.listed === "number" && target.listed > 0
              ? ` with ${target.listed} child ${target.listed === 1 ? "Concept" : "Concepts"} listed in its Table of Contents.`
              : "."}
          </p>
        </section>
      )}

      {nodeQuery.isLoading && (
        <div className="flex flex-col gap-2">
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-24 w-full" />
        </div>
      )}

      {nodeQuery.error && (
        <p className="rounded-lg border border-border/70 bg-muted/35 p-2.5 text-xs text-muted-foreground">
          Could not load full Concept docs from the graph ({nodeQuery.error instanceof Error ? nodeQuery.error.message : "unavailable"}).
        </p>
      )}

      {description && (
        <section className="min-w-0">
          <SectionHeading>Description</SectionHeading>
          <p className="text-[13px] leading-relaxed text-muted-foreground">{description}</p>
        </section>
      )}

      {childNeighbors.length > 0 && (
        <section className="min-w-0" data-testid="inspector-concept-toc">
          <SectionHeading>
            {target.injected ? "Table of Contents (Listed Children)" : `Child Concepts (${childNeighbors.length})`}
          </SectionHeading>
          <div className="flex flex-col gap-1.5">
            {childNeighbors.map((child) => {
              const detail = childDetailsQuery.data?.get(child.ref_id);
              const detailNode = detail && !("error" in detail) ? (detail as GraphNode) : undefined;
              const childDesc =
                detailNode && typeof detailNode.properties.description === "string"
                  ? String(detailNode.properties.description).trim()
                  : "";
              const childSeeded = child.seeded || detailNode?.seeded;
              const childSeededRepo = child.seededRepo || detailNode?.seededRepo;
              return (
                <button
                  key={child.ref_id}
                  type="button"
                  data-testid="inspector-toc-child"
                  onClick={() =>
                    onNavigate?.({
                      kind: "concept",
                      refId: child.ref_id,
                      name: child.name,
                      ...(childSeeded ? { seeded: true } : {}),
                      ...(childSeededRepo ? { seededRepo: childSeededRepo } : {}),
                    })
                  }
                  className="flex w-full min-w-0 cursor-pointer flex-col gap-0.5 rounded-lg border border-border/70 bg-muted/35 px-2.5 py-2 text-left transition-colors hover:border-amber-500/50 hover:bg-amber-500/10"
                >
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                    <ConceptNodeIcon size={11} className="shrink-0 text-amber-700 dark:text-amber-300" />
                    <span className="truncate">{child.name}</span>
                    <SeededConceptIcon seeded={childSeeded} repository={childSeededRepo} size={11} />
                  </span>
                  {childDesc && (
                    <span className="line-clamp-2 text-[11.5px] leading-snug text-muted-foreground">{childDesc}</span>
                  )}
                </button>
              );
            })}
          </div>
        </section>
      )}

      {docs ? (
        <section className="min-w-0" data-testid="inspector-concept-docs">
          <SectionHeading>Concept Docs</SectionHeading>
          <SafeMarkdown text={docs} />
        </section>
      ) : fallbackProse.length > 0 ? (
        <section className="min-w-0" data-testid="inspector-concept-docs">
          <SectionHeading>Concept Docs</SectionHeading>
          {fallbackProse.map(([k, md]) => (
            <SafeMarkdown key={k} text={md} />
          ))}
        </section>
      ) : !nodeQuery.isLoading && !nodeQuery.error ? (
        <p className="text-xs italic text-muted-foreground">This Concept has no Markdown docs stored yet.</p>
      ) : null}
    </div>
  );
}

function WalkBody({
  target,
  tab,
  onNavigate,
}: {
  target: Extract<InspectorTarget, { kind: "walk" }>;
  tab: InspectorTab;
  onNavigate?: (t: InspectorTarget) => void;
}) {
  const client = useStrutClient();
  const refIds = useMemo(
    () => [...new Set(target.nodes.map((n) => n.ref_id).filter(Boolean))],
    [target.nodes],
  );

  const edgesQuery = useQuery({
    queryKey: ["strut", EDGES, "walk", refIds],
    queryFn: () => getEdges(client, refIds, { lineage: "PARENT_OF", depth: 2 }),
    enabled: refIds.length > 0,
    staleTime: 60_000,
  });

  const layout = useMemo(
    () => deriveWalkGraph(target.rootRefId, target.nodes, edgesQuery.data ?? null),
    [target.rootRefId, target.nodes, edgesQuery.data],
  );

  if (tab === "raw") {
    return (
      <section className="min-w-0">
        <SectionHeading>Walked Graph Record</SectionHeading>
        <pre className="overflow-x-auto rounded-lg border border-border/70 bg-muted/40 p-2.5 font-mono text-[11px] leading-relaxed text-foreground">
          {JSON.stringify({ rootRefId: target.rootRefId, nodes: target.nodes, edges: edgesQuery.data?.edges ?? [] }, null, 2)}
        </pre>
      </section>
    );
  }

  return (
    <div className="flex flex-col gap-4" data-testid="inspector-walk-body">
      <section className="min-w-0">
        <SectionHeading>Graph Walk</SectionHeading>
        <div className="rounded-lg border border-border/70 bg-muted/25 p-2">
          <svg
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            role="img"
            aria-label={`Graph walk branching from ${layout.rootName}`}
            data-testid="inspector-walk-svg"
            className="h-auto w-full select-none"
          >
            {layout.edges.map((e, i) => (
              <g key={e.id}>
                <line
                  x1={e.x1}
                  y1={e.y1}
                  x2={e.x2}
                  y2={e.y2}
                  stroke={e.explicit ? "#0071e3" : "#94a3b8"}
                  strokeWidth={e.explicit ? 1.8 : 1.3}
                  strokeDasharray={e.explicit ? undefined : "4 3"}
                  opacity={e.explicit ? 0.8 : 0.6}
                />
                <rect
                  x={e.mx - 32}
                  y={e.my - 9}
                  width={64}
                  height={16}
                  rx={8}
                  fill="var(--background, #ffffff)"
                  stroke="var(--border, #e2e8f0)"
                  strokeWidth={1}
                />
                <text
                  x={e.mx}
                  y={e.my + 2.5}
                  textAnchor="middle"
                  fontSize={8.5}
                  fontWeight={600}
                  fill="var(--muted-foreground, #64748b)"
                >
                  {clipName(e.label, 12)}
                </text>
                {e.explicit && (
                  <circle r={3.2} fill="#0071e3">
                    <animate attributeName="cx" from={e.x1} to={e.x2} dur={`${1.5 + (i % 4) * 0.25}s`} repeatCount="indefinite" />
                    <animate attributeName="cy" from={e.y1} to={e.y2} dur={`${1.5 + (i % 4) * 0.25}s`} repeatCount="indefinite" />
                  </circle>
                )}
              </g>
            ))}

            {layout.nodes.map((n) => {
              const shortLabel = clipName(n.name, 22);
              const handleOpen = () =>
                onNavigate?.({
                  kind: "concept",
                  refId: n.refId,
                  name: n.name,
                  ...(n.peer ? { peer: n.peer } : {}),
                });
              return (
                <g
                  key={n.id}
                  role="button"
                  tabIndex={0}
                  data-testid="walk-graph-node"
                  onClick={handleOpen}
                  onKeyDown={(ev) => {
                    if (ev.key === "Enter" || ev.key === " ") {
                      ev.preventDefault();
                      handleOpen();
                    }
                  }}
                  className="cursor-pointer outline-none"
                >
                  <title>{`${n.name} — click to read Concept docs`}</title>
                  {n.isRoot && (
                    <circle cx={n.x} cy={n.y} r={19} fill="none" stroke="#0071e3" strokeWidth={1.2} opacity={0.3} />
                  )}
                  <circle
                    cx={n.x}
                    cy={n.y}
                    r={n.isRoot ? 14 : 12}
                    fill={n.isRoot ? "#edf5ff" : "#fdf5ea"}
                    stroke={n.isRoot ? "#0071e3" : "#8f4700"}
                    strokeWidth={2}
                  />
                  <text
                    x={n.x}
                    y={n.isRoot ? n.y - 21 : n.y + 25}
                    textAnchor="middle"
                    fontSize={n.isRoot ? 11.5 : 10.5}
                    fontWeight={n.isRoot ? 600 : 500}
                    fill="currentColor"
                  >
                    {shortLabel}
                  </text>
                </g>
              );
            })}
          </svg>
          <p className="mt-1 text-center text-[11px] text-muted-foreground">
            Click any Concept node to read its full docs
          </p>
        </div>
      </section>

      <section className="min-w-0">
        <SectionHeading>{`Concepts in Walk (${target.nodes.length})`}</SectionHeading>
        <div className="flex flex-wrap gap-1.5">
          {target.nodes.map((n) => (
            <button
              key={n.ref_id || n.name}
              type="button"
              onClick={() =>
                onNavigate?.({
                  kind: "concept",
                  refId: n.ref_id,
                  name: n.name || n.ref_id,
                  ...(n.peer ? { peer: n.peer } : {}),
                })
              }
              className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/10 px-2.5 py-0.5 text-xs font-medium text-amber-800 transition-colors hover:border-amber-600/60 hover:bg-amber-500/15 dark:text-amber-200"
            >
              <ConceptNodeIcon size={11} className="shrink-0" />
              <span className="truncate">{n.name}</span>
              <SeededConceptIcon seeded={n.seeded} repository={n.seededRepo} size={10} className="text-current opacity-75" />
            </button>
          ))}
        </div>
      </section>
    </div>
  );
}

function ClaimBody({
  target,
  tab,
}: {
  target: Extract<InspectorTarget, { kind: "claim" }>;
  tab: InspectorTab;
}) {
  const { claim, jobTitle } = target;
  if (tab === "raw") {
    return (
      <section className="min-w-0">
        <SectionHeading>Claim Record</SectionHeading>
        <pre className="overflow-x-auto rounded-lg border border-border/70 bg-muted/40 p-2.5 font-mono text-[11px] leading-relaxed text-foreground">
          {JSON.stringify(claim, null, 2)}
        </pre>
      </section>
    );
  }

  const statusLabel =
    claim.status === "supported"
      ? "Supported"
      : claim.status === "refuted"
        ? "Refuted"
        : claim.status === "stale"
          ? "Stale"
          : "Unknown";
  const statusClass =
    claim.status === "supported"
      ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
      : claim.status === "refuted"
        ? "bg-destructive/12 text-destructive"
        : claim.status === "stale"
          ? "bg-amber-500/12 text-amber-700 dark:text-amber-300"
          : "bg-muted text-muted-foreground";

  const checkNames = claim.checks.map((c) => c.name).filter(Boolean).join(", ");
  const locatorUrl = claim.latest?.locator?.url;
  const locatorFile = claim.latest?.locator?.file;
  const observedText = claim.latest?.content ? readableText(claim.latest.content, { multiline: true }) : "";

  return (
    <div className="flex flex-col gap-4" data-testid="inspector-claim-card">
      <section className="min-w-0">
        <SectionHeading>Verification Evidence</SectionHeading>
        <div className="flex flex-col gap-2.5 rounded-lg border border-border/70 bg-muted/35 p-3 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className={cn("rounded-full px-2 py-0.5 text-[11px] font-semibold", statusClass)}>
              {statusLabel}
            </span>
            {checkNames && <span className="text-muted-foreground">via {checkNames}</span>}
            {claim.assertedOnly && (
              <span className="rounded-full bg-amber-500/12 px-2 py-0.5 text-[10.5px] font-medium text-amber-700 dark:text-amber-300">
                Asserted only
              </span>
            )}
          </div>

          <p className="text-[13px] font-medium leading-snug text-foreground">{claim.text}</p>

          {observedText ? (
            <div className="flex flex-col gap-0.5">
              <span className="text-[11px] font-semibold text-muted-foreground">Observed</span>
              <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground">{observedText}</p>
            </div>
          ) : (
            <p className="text-xs italic text-muted-foreground">No verification evidence recorded yet.</p>
          )}

          {(locatorUrl || locatorFile) && (
            <div className="flex flex-col gap-0.5 border-t border-border/60 pt-2">
              <span className="text-[11px] font-semibold text-muted-foreground">Evidence</span>
              {locatorUrl ? (
                <a
                  href={locatorUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 break-all text-sky-600 hover:underline dark:text-sky-400"
                >
                  <span>{locatorUrl}</span>
                  <ExternalLink className="size-3 shrink-0" />
                </a>
              ) : (
                <code className="break-all font-mono text-[11.5px] text-foreground">{locatorFile}</code>
              )}
            </div>
          )}

          {jobTitle && (
            <div className="text-[11px] text-muted-foreground">
              Source job: <span className="font-medium text-foreground">{jobTitle}</span>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

function DeliverableBody({
  target,
  tab,
}: {
  target: Extract<InspectorTarget, { kind: "deliverable" }>;
  tab: InspectorTab;
}) {
  const { artifact, jobTitle } = target;
  if (tab === "raw") {
    return (
      <section className="min-w-0">
        <SectionHeading>Deliverable Record</SectionHeading>
        <pre className="overflow-x-auto rounded-lg border border-border/70 bg-muted/40 p-2.5 font-mono text-[11px] leading-relaxed text-foreground">
          {JSON.stringify({ artifact, jobTitle }, null, 2)}
        </pre>
      </section>
    );
  }

  const detailEntries = formatOverviewEntries({
    kind: artifact.label || artifact.kind,
    ...(jobTitle ? { sourceJob: jobTitle } : {}),
    ...(artifact.url ? { link: artifact.url } : {}),
    ...(artifact.path ? { file: artifact.path } : {}),
    ...(artifact.peer ? { peer: `@${artifact.peer}` } : {}),
  });

  return (
    <div className="flex flex-col gap-4" data-testid="inspector-deliverable-card">
      {artifact.summary && (
        <section className="min-w-0">
          <SectionHeading>Summary</SectionHeading>
          <p className="text-[13px] leading-relaxed text-foreground">
            {readableText(artifact.summary, { multiline: true })}
          </p>
        </section>
      )}
      <ReadableSection title="Deliverable Details" entries={detailEntries} />
    </div>
  );
}

function SpanBody({
  target,
  tab,
  onNavigate,
}: {
  target: Extract<InspectorTarget, { kind: "span" }>;
  tab: InspectorTab;
  onNavigate?: (t: InspectorTarget) => void;
}) {
  const telemetry = useMemo(() => deriveTelemetry(target.session), [target.session]);
  const inputEntries = useMemo(() => formatOverviewEntries(target.input, "input"), [target.input]);
  const isErr = Boolean(target.error || target.status === "error");
  const isSystemPrompt = target.title === "System Prompt";
  const outputEntries = useMemo(
    () => formatOverviewEntries(isErr ? target.error ?? target.output : target.output, isErr ? "error" : "result"),
    [isErr, target.error, target.output],
  );

  const accessedConcepts = useMemo(() => {
    const raw: AccessedNode[] = [
      ...(target.harnessStep?.nodes ?? []),
      ...(target.turn?.nodes ?? []),
    ];
    const seen = new Set<string>();
    const out: AccessedNode[] = [];
    for (const n of raw) {
      if (n.node_type !== "Concept") continue;
      const key = n.ref_id || n.name || "";
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(n);
    }
    return out;
  }, [target.harnessStep, target.turn]);

  if (tab === "raw") {
    return (
      <section className="min-w-0">
        <SectionHeading>Span Record</SectionHeading>
        <pre className="overflow-x-auto rounded-lg border border-border/70 bg-muted/40 p-2.5 font-mono text-[11px] leading-relaxed text-foreground">
          {JSON.stringify(
            {
              id: target.id,
              title: target.title,
              badge: target.badge,
              status: target.status,
              startedAt: target.startedAt,
              durationMs: target.durationMs,
              workflow: target.workflow,
              runId: target.runId,
              input: target.input,
              output: target.output,
              ...(target.error ? { error: target.error } : {}),
            },
            null,
            2,
          )}
        </pre>
      </section>
    );
  }

  if (target.compaction) {
    const c = target.compaction;
    const triggerLabel =
      c.where === "open"
        ? "Start of turn (before first model call)"
        : c.where === "step"
          ? "Mid-turn (between tool steps)"
          : c.where;
    const detailEntries: OverviewEntry[] = [
      { key: "trigger", label: "Trigger", kind: "scalar", text: triggerLabel },
      { key: "messages", label: "Messages Summarized", kind: "scalar", text: String(c.messages) },
      { key: "tokens", label: "Context Size Before Compaction", kind: "scalar", text: `${fmtTokens(c.tokens)} tokens` },
      ...(c.durationMs !== undefined
        ? [{ key: "duration", label: "Duration", kind: "scalar" as const, text: fmtDuration(c.durationMs) }]
        : []),
    ];
    const errorEntries = c.error ? formatOverviewEntries(c.error, "error") : [];

    return (
      <div className="flex flex-col gap-4" data-testid="inspector-span-body">
        {telemetry && <TelemetryCard telemetry={telemetry} />}

        <ReadableSection title="Compaction Details" entries={detailEntries} />

        {c.error && <ReadableSection title="Error Details" entries={errorEntries} isError />}

        {c.summary ? (
          <section className="min-w-0" data-testid="inspector-compaction-summary">
            <SectionHeading>Compaction Summary</SectionHeading>
            <div className="rounded-lg border border-border/60 bg-muted/25 p-3">
              <SafeMarkdown text={c.summary} />
            </div>
          </section>
        ) : !c.error ? (
          <p className="text-xs italic text-muted-foreground">No compaction summary text was recorded for this event.</p>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4" data-testid="inspector-span-body">
      {telemetry && <TelemetryCard telemetry={telemetry} />}

      {accessedConcepts.length > 0 && (
        <section className="min-w-0">
          <SectionHeading>Concepts Referenced</SectionHeading>
          <div className="flex flex-wrap gap-1.5">
            {accessedConcepts.map((n) => (
              <button
                key={n.ref_id || n.name}
                type="button"
                onClick={() =>
                  onNavigate?.({
                    kind: "concept",
                    refId: n.ref_id,
                    name: n.name || n.ref_id,
                    ...(n.peer ? { peer: n.peer } : {}),
                  })
                }
                className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/10 px-2.5 py-0.5 text-xs font-medium text-amber-800 transition-colors hover:border-amber-600/60 hover:bg-amber-500/15 dark:text-amber-200"
              >
                <ConceptNodeIcon size={11} className="shrink-0" />
                <span className="truncate">{n.name}</span>
                <SeededConceptIcon seeded={n.seeded} repository={n.seededRepo} size={10} className="text-current opacity-75" />
              </button>
            ))}
          </div>
        </section>
      )}

      <ReadableSection title="What Was Passed In" entries={inputEntries} />
      <ReadableSection
        title={isErr ? "Error Details" : isSystemPrompt ? "System Prompt" : "Result"}
        entries={outputEntries}
        isError={isErr}
      />

      {!telemetry && inputEntries.length === 0 && outputEntries.length === 0 && accessedConcepts.length === 0 && (
        <p className="text-xs italic text-muted-foreground">No additional details recorded for this step.</p>
      )}
    </div>
  );
}

export function TraceInspector({
  target,
  mode = "docked",
  canGoBack = false,
  onBack,
  onClose,
  onNavigate,
  className,
}: TraceInspectorProps) {
  const [tab, setTab] = useState<InspectorTab>("overview");
  const targetKey = inspectorTargetKey(target);
  const conceptNodeQuery = useNode(target?.kind === "concept" && !target.peer ? target.refId : undefined);

  useEffect(() => {
    setTab("overview");
  }, [targetKey]);

  if (!target) {
    if (mode === "sheet") return null;
    return (
      <aside
        aria-label="Span inspector"
        data-testid="trace-inspector"
        data-mode="docked"
        className={cn(
          "flex h-full min-h-0 flex-col items-center justify-center border-l border-border/80 bg-background p-6 text-center",
          className,
        )}
      >
        <p className="max-w-[260px] text-xs leading-relaxed text-muted-foreground" data-testid="inspector-empty">
          Select any turn, step, Concept, claim, or deliverable to inspect its details.
        </p>
      </aside>
    );
  }

  let badgeLabel = "Span";
  let badgeClass = "bg-muted text-foreground";
  let title = "";
  let statusChip: { label: string; isError?: boolean } | null = null;
  const metaParts: string[] = [];

  if (target.kind === "concept") {
    badgeLabel = target.nodeType || "Concept";
    badgeClass = "bg-amber-500/12 text-amber-800 dark:text-amber-200";
    title = target.name;
    if (target.peer) metaParts.push(`@${target.peer}`);
    if (target.injected) metaParts.push("Injected");
    if (typeof target.listed === "number" && target.listed > 0) metaParts.push(`${target.listed} listed`);
  } else if (target.kind === "walk") {
    badgeLabel = "Graph Walk";
    badgeClass = "bg-amber-500/12 text-amber-800 dark:text-amber-200";
    title = `Walked ${target.nodes.length} ${target.nodes.length === 1 ? "Concept" : "Concepts"}`;
  } else if (target.kind === "claim") {
    badgeLabel = "Claim";
    badgeClass = "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300";
    title = clipName(target.claim.text, 72);
    if (target.jobTitle) metaParts.push(`From: ${target.jobTitle}`);
  } else if (target.kind === "deliverable") {
    badgeLabel = target.artifact.label || target.artifact.kind;
    badgeClass = "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300";
    title = target.artifact.title;
    if (target.jobTitle) metaParts.push(`From: ${target.jobTitle}`);
  } else {
    badgeLabel = target.badge || "Span";
    badgeClass =
      badgeLabel === "Job"
        ? "bg-indigo-500/12 text-indigo-700 dark:text-indigo-300"
        : badgeLabel === "Jamie"
          ? "bg-sky-500/12 text-sky-700 dark:text-sky-300"
          : badgeLabel === "Step" || badgeLabel === "Harness"
            ? "bg-amber-500/12 text-amber-700 dark:text-amber-300"
            : "bg-muted text-foreground";
    title = target.title || target.id;
    const isErr = Boolean(target.error || target.status === "error");
    if (target.status) {
      statusChip = {
        label: isErr ? "Error" : target.status === "running" ? "Running" : target.status === "aborted" ? "Aborted" : "Success",
        isError: isErr,
      };
    }
    if (target.durationMs !== undefined && target.durationMs !== null && target.durationMs > 0) {
      metaParts.push(`Latency ${fmtDuration(target.durationMs)}`);
    }
    if (target.session?.usage?.totalTokens) {
      metaParts.push(`${fmtTokens(target.session.usage.totalTokens)} tokens`);
    }
    if (target.session?.cost && target.session.cost > 0) {
      metaParts.push(fmtCost(target.session.cost));
    }
  }

  return (
    <aside
      aria-label="Span inspector"
      data-testid="trace-inspector"
      data-mode={mode}
      className={cn(
        "flex h-full min-h-0 flex-col bg-background",
        mode === "sheet"
          ? "absolute inset-0 z-20 border-l border-border shadow-lg"
          : "border-l border-border/80",
        className,
      )}
    >
      {/* Header */}
      <div className="flex shrink-0 items-start justify-between gap-2 border-b border-border/80 bg-muted/20 px-3 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className={cn("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-semibold", badgeClass)}>
              {(target.kind === "concept" || target.kind === "walk") && <ConceptNodeIcon size={10} />}
              {badgeLabel}
            </span>
            {statusChip && (
              <span
                className={cn(
                  "rounded-full px-2 py-0.5 text-[10.5px] font-medium",
                  statusChip.isError
                    ? "bg-destructive/12 text-destructive"
                    : "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
                )}
              >
                {statusChip.label}
              </span>
            )}
          </div>
          <h3 className="mt-1 flex items-center gap-1.5 break-words text-sm font-semibold leading-snug text-foreground" data-testid="inspector-title">
            <span className="min-w-0">{title}</span>
            {target.kind === "concept" && (
              <SeededConceptIcon
                seeded={target.seeded ?? conceptNodeQuery.data?.seeded}
                repository={target.seededRepo ?? conceptNodeQuery.data?.seededRepo}
                size={13}
              />
            )}
          </h3>
          {metaParts.length > 0 && (
            <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] tabular-nums text-muted-foreground">
              {metaParts.map((p, i) => (
                <span key={i}>
                  {i > 0 ? "· " : ""}
                  {p}
                </span>
              ))}
            </p>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {canGoBack && onBack && (
            <button
              type="button"
              onClick={onBack}
              data-testid="inspector-back"
              aria-label="Back to previous view"
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-border bg-background px-2 text-xs font-medium text-foreground transition-colors hover:bg-muted"
            >
              <ArrowLeft className="size-3.5" />
              <span>Back</span>
            </button>
          )}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              data-testid="inspector-close"
              aria-label="Close inspector"
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <X className="size-4" />
            </button>
          )}
        </div>
      </div>

      {/* Two tabs only: Overview (default) and Raw JSON */}
      <div
        role="tablist"
        aria-label="Inspector view"
        className="flex shrink-0 items-center gap-1 border-b border-border/80 px-3"
      >
        {(
          [
            ["overview", "Overview"],
            ["raw", "Raw JSON"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            data-testid={`inspector-tab-${id}`}
            onClick={() => setTab(id)}
            className={cn(
              "-mb-px cursor-pointer border-b-2 px-2.5 py-2 text-xs font-medium transition-colors",
              tab === id
                ? "border-sky-500 text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Scrollable body */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3 pb-8" data-testid="inspector-body">
        {target.kind === "concept" && <ConceptBody target={target} tab={tab} {...(onNavigate ? { onNavigate } : {})} />}
        {target.kind === "walk" && <WalkBody target={target} tab={tab} {...(onNavigate ? { onNavigate } : {})} />}
        {target.kind === "claim" && <ClaimBody target={target} tab={tab} />}
        {target.kind === "deliverable" && <DeliverableBody target={target} tab={tab} />}
        {target.kind === "span" && <SpanBody target={target} tab={tab} {...(onNavigate ? { onNavigate } : {})} />}
      </div>
    </aside>
  );
}

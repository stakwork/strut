// Unfiltered Ontology view: shows every Schema node, raw property, attribute,
// and ontology edge stored in Neo4j / LadybugDB — in either an in-place
// list/sidebar inspector or an interactive ReactFlow graph mode.
import { useCallback, useMemo, useState, type ReactNode } from "react";
import {
  Background,
  BaseEdge,
  Controls,
  EdgeLabelRenderer,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  getBezierPath,
  type Edge,
  type EdgeProps,
  type EdgeTypes,
  type Node,
  type NodeProps,
  type NodeTypes,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { ArrowRight, Check, Copy, Database, GitBranch, List, Loader2, Network, Search, X } from "lucide-react";
import { useHost } from "@strut/kit";
import { edgeColor, nodeColor } from "strut/views";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { useRawOntology } from "../lib/read";
import {
  ONTOLOGY_NODE_H,
  ONTOLOGY_NODE_W,
  edgesForSchema,
  filterRawSchemas,
  formatRawValue,
  layoutOntologyGraph,
  rawCoreProperties,
  type OntologyDomainBand,
  type RawOntologyData,
  type RawOntologyEdge,
  type RawOntologySchema,
} from "../lib/raw-ontology";
import { Dot, SectionLabel } from "./bits";
import { SchemaDeleteControls, useDeleteSchemaDialog } from "./DeleteSchemaDialog";
import { activeChildSchemas, schemaDeleteGuard, type DeleteSchemaMode, type DeleteSchemaResult } from "../lib/schema-delete";

export type OntologyViewMode = "graph" | "list";

interface SchemaCardData extends Record<string, unknown> {
  schema: RawOntologySchema | null;
  wildcard?: boolean;
  selected: boolean;
  dimmed: boolean;
}

interface DomainBandData extends Record<string, unknown> {
  band: OntologyDomainBand;
}

interface OntologyEdgeData extends Record<string, unknown> {
  inheritance: boolean;
  edgeTypes: string[];
  dimmed: boolean;
  highlighted: boolean;
  showLabel: boolean;
}

function DomainBandNode({ data }: NodeProps<Node<DomainBandData>>) {
  const { band } = data;
  return (
    <div
      className="pointer-events-none h-full w-full rounded-xl border border-dashed border-border/70 bg-muted/20"
      data-testid="ontology-domain-band"
      data-domain={band.domain}
    >
      <div className="flex items-center gap-2 px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
        <span>{band.domain}</span>
        <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] font-normal tabular-nums">{band.count}</span>
      </div>
    </div>
  );
}

function SchemaGraphNode({ data }: NodeProps<Node<SchemaCardData>>) {
  const { schema, wildcard, selected, dimmed } = data;
  const color = wildcard ? "#94a3b8" : nodeColor(schema?.type ?? "");
  const attrCount = schema ? Object.keys(schema.attributes).length + Object.keys(schema.inheritedAttributes).length : 0;

  return (
    <div
      className={cn(
        "relative flex h-full w-full flex-col justify-between rounded-lg border bg-background px-3 py-2 shadow-xs transition-opacity",
        selected ? "border-primary ring-2 ring-primary/30" : "border-border hover:border-foreground/40",
        schema?.deleted && "border-dashed opacity-70",
        dimmed && "opacity-25",
      )}
      style={{ borderLeftWidth: 4, borderLeftColor: color }}
      data-testid="ontology-graph-node"
      data-schema-type={wildcard ? "*" : schema?.type}
    >
      <Handle type="target" id="left-target" position={Position.Left} className="!size-2 !border-0 !bg-transparent" />
      <Handle type="source" id="left-source" position={Position.Left} className="!size-2 !border-0 !bg-transparent" />
      <Handle type="source" id="right-source" position={Position.Right} className="!size-2 !border-0 !bg-transparent" />
      <Handle type="target" id="right-target" position={Position.Right} className="!size-2 !border-0 !bg-transparent" />
      <Handle type="target" id="top-target" position={Position.Top} className="!size-2 !border-0 !bg-transparent" />
      <Handle type="source" id="top-source" position={Position.Top} className="!size-2 !border-0 !bg-transparent" />
      <Handle type="source" id="bottom-source" position={Position.Bottom} className="!size-2 !border-0 !bg-transparent" />
      <Handle type="target" id="bottom-target" position={Position.Bottom} className="!size-2 !border-0 !bg-transparent" />

      <div className="flex items-center gap-1.5">
        <span className="truncate font-mono text-xs font-semibold text-foreground">{wildcard ? "* (any type)" : schema?.type}</span>
        <span className="flex-1" />
        {schema && (
          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] tabular-nums text-muted-foreground" title="Nodes in graph">
            {schema.count.toLocaleString()}
          </span>
        )}
      </div>

      {wildcard ? (
        <p className="truncate text-[11px] text-muted-foreground">Wildcard edge sentinel</p>
      ) : (
        <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
          <span className="truncate">{attrCount} {attrCount === 1 ? "attr" : "attrs"}</span>
          {schema?.parent && (
            <span className="inline-flex min-w-0 items-center gap-0.5 truncate font-mono text-muted-foreground/80" title={`CHILD_OF ${schema.parent}`}>
              <GitBranch className="size-2.5 shrink-0" />
              <span className="truncate">{schema.parent}</span>
            </span>
          )}
          <span className="flex-1" />
          {schema?.system && <span className="shrink-0 rounded border px-1 text-[9px] uppercase">sys</span>}
          {schema?.deleted && <span className="shrink-0 rounded border border-destructive/40 px-1 text-[9px] uppercase text-destructive">del</span>}
          {schema?.keptBy && <span className="shrink-0 rounded border px-1 text-[9px]" title={`Private domain kept by ${schema.keptBy}`}>priv</span>}
        </div>
      )}
    </div>
  );
}

function OntologyEdgeLine({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  label,
  markerEnd,
  data,
}: EdgeProps<Edge<OntologyEdgeData>>) {
  const inheritance = Boolean(data?.inheritance);
  const dimmed = Boolean(data?.dimmed);
  const highlighted = Boolean(data?.highlighted);
  const showLabel = Boolean(data?.showLabel);
  const [path, lx, ly] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  const primaryType = data?.edgeTypes?.[0] ?? "";
  const stroke = inheritance ? "#f59e0b" : edgeColor(primaryType);
  const text = typeof label === "string" ? label : "";

  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        markerEnd={markerEnd}
        style={{
          stroke,
          strokeWidth: highlighted ? 2.5 : 1.75,
          strokeDasharray: inheritance ? "6 4" : undefined,
          opacity: dimmed ? 0.12 : highlighted ? 1 : inheritance ? 0.72 : 0.8,
        }}
      />
      {text && !dimmed && showLabel && (
        <EdgeLabelRenderer>
          <span
            title={data?.edgeTypes?.join(", ") || text}
            className={cn(
              "nodrag nopan pointer-events-none absolute max-w-[140px] truncate rounded-full border px-1.5 py-0.5 font-mono text-[9px] leading-tight shadow-2xs",
              highlighted ? "z-20 font-semibold" : "opacity-85",
            )}
            style={{
              transform: `translate(-50%, -50%) translate(${lx}px, ${ly}px)`,
              background: "var(--background)",
              borderColor: stroke,
              color: "var(--foreground)",
            }}
          >
            {text}
          </span>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

const NODE_TYPES: NodeTypes = {
  schema: SchemaGraphNode,
  band: DomainBandNode,
};

const EDGE_TYPES: EdgeTypes = {
  ontology: OntologyEdgeLine,
};

function RawSchemaInspector({
  schema,
  edges,
  childSchemas = [],
  admin = false,
  onRequestDelete,
  onSelectType,
  onBrowseType,
  onClose,
}: {
  schema: RawOntologySchema;
  edges: readonly RawOntologyEdge[];
  childSchemas?: readonly string[];
  admin?: boolean;
  onRequestDelete?: (type: string, mode: DeleteSchemaMode) => void;
  onSelectType: (type: string) => void;
  onBrowseType?: (type: string) => void;
  onClose?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [showJson, setShowJson] = useState(true);
  const coreProps = useMemo(() => rawCoreProperties(schema), [schema]);
  const ownAttrs = useMemo(() => Object.entries(schema.attributes).sort(([a], [b]) => a.localeCompare(b)), [schema.attributes]);
  const inhAttrs = useMemo(() => Object.entries(schema.inheritedAttributes).sort(([a], [b]) => a.localeCompare(b)), [schema.inheritedAttributes]);
  const rels = useMemo(() => edgesForSchema(schema.type, edges), [schema.type, edges]);
  const rawJson = useMemo(() => JSON.stringify(schema.raw, null, 2), [schema.raw]);
  const deleteGuard = useMemo(
    () => (admin ? schemaDeleteGuard({ type: schema.type, deleted: schema.deleted, childSchemas }) : null),
    [admin, schema.type, schema.deleted, childSchemas],
  );

  const copyJson = () => {
    void navigator.clipboard?.writeText(rawJson);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="ontology-schema-detail" data-schema-type={schema.type}>
      <header className="flex shrink-0 items-start gap-2 border-b px-4 py-3">
        <Dot type={schema.type} className="mt-1.5 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <h3 className="truncate font-mono text-sm font-semibold text-foreground">{schema.type}</h3>
            <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">{schema.domain}</span>
            {schema.system && <span className="rounded border px-1.5 py-0.5 text-[10px] uppercase text-muted-foreground">system</span>}
            {schema.deleted && <span className="rounded border border-destructive/40 px-1.5 py-0.5 text-[10px] uppercase text-destructive">deleted</span>}
            {!schema.untypedSearch && <span className="rounded border px-1.5 py-0.5 text-[10px] text-muted-foreground">untyped_search: false</span>}
            {schema.keptBy && <span className="rounded border px-1.5 py-0.5 text-[10px] text-muted-foreground">private ({schema.keptBy})</span>}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span className="tabular-nums">{schema.count.toLocaleString()} {schema.count === 1 ? "node" : "nodes"}</span>
            {schema.parent && (
              <button
                type="button"
                onClick={() => onSelectType(schema.parent!)}
                className="inline-flex items-center gap-1 font-mono text-xs hover:text-foreground"
              >
                <GitBranch className="size-3" />
                {schema.parent}
              </button>
            )}
            {onBrowseType && schema.count > 0 && !schema.system && !schema.deleted && (
              <button
                type="button"
                onClick={() => onBrowseType(schema.type)}
                className="inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] text-foreground hover:bg-muted"
              >
                Browse nodes
                <ArrowRight className="size-3" />
              </button>
            )}
          </div>
          {schema.description && <p className="mt-1.5 text-xs text-muted-foreground">{schema.description}</p>}
        </div>
        {onClose && (
          <button type="button" onClick={onClose} aria-label="Close schema detail" className="rounded p-1 text-muted-foreground hover:text-foreground">
            <X className="size-4" />
          </button>
        )}
      </header>

      {admin && deleteGuard && onRequestDelete && (
        <div className="shrink-0 border-b bg-muted/15 px-4 py-2.5">
          <SchemaDeleteControls type={schema.type} guard={deleteGuard} onRequest={onRequestDelete} />
        </div>
      )}

      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4 text-xs">
        <section className="space-y-2">
          <SectionLabel>Schema properties ({coreProps.length})</SectionLabel>
          <div className="overflow-hidden rounded-md border">
            <table className="w-full border-collapse text-left">
              <tbody>
                {coreProps.map(([k, v]) => (
                  <tr key={k} className="border-b last:border-b-0">
                    <th className="w-36 align-top bg-muted/30 px-2.5 py-1.5 font-mono text-[11px] font-medium text-muted-foreground">{k}</th>
                    <td className="break-all px-2.5 py-1.5 font-mono text-[11px] text-foreground">{formatRawValue(v)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="space-y-2">
          <SectionLabel>Attributes ({ownAttrs.length})</SectionLabel>
          {ownAttrs.length === 0 ? (
            <p className="text-muted-foreground">No own attributes declared.</p>
          ) : (
            <div className="overflow-hidden rounded-md border">
              <table className="w-full border-collapse text-left">
                <tbody>
                  {ownAttrs.map(([k, v]) => {
                    const optional = typeof v === "string" && v.startsWith("?");
                    return (
                      <tr key={k} className="border-b last:border-b-0">
                        <th className="w-40 align-top bg-muted/30 px-2.5 py-1.5 font-mono text-[11px] font-medium text-foreground">{k}</th>
                        <td className="px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground">
                          <span>{String(v)}</span>
                          {!optional && <span className="ml-1.5 rounded bg-amber-500/15 px-1 py-0.5 text-[9px] font-sans uppercase text-amber-600 dark:text-amber-400">req</span>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {inhAttrs.length > 0 && (
          <section className="space-y-2">
            <SectionLabel>Inherited attributes ({inhAttrs.length})</SectionLabel>
            <div className="overflow-hidden rounded-md border">
              <table className="w-full border-collapse text-left">
                <tbody>
                  {inhAttrs.map(([k, v]) => (
                    <tr key={k} className="border-b last:border-b-0">
                      <th className="w-40 align-top bg-muted/30 px-2.5 py-1.5 font-mono text-[11px] font-medium text-muted-foreground">{k}</th>
                      <td className="px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground">{String(v)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        <section className="space-y-2">
          <SectionLabel>
            Ontology edges ({rels.outgoing.length + rels.incoming.length + rels.wildcard.length})
          </SectionLabel>
          {rels.outgoing.length + rels.incoming.length + rels.wildcard.length === 0 ? (
            <p className="text-muted-foreground">No schema edges declared.</p>
          ) : (
            <div className="space-y-2">
              {rels.outgoing.length > 0 && (
                <div className="space-y-1">
                  <p className="text-[11px] font-medium text-muted-foreground">Outgoing ({rels.outgoing.length})</p>
                  <div className="flex flex-wrap gap-1.5">
                    {rels.outgoing.map((e, i) => (
                      <button
                        key={`${e.edge_type}-${e.target_type}-${i}`}
                        type="button"
                        onClick={() => onSelectType(e.target_type)}
                        className="inline-flex items-center gap-1 rounded-md border px-2 py-1 font-mono text-[11px] hover:bg-muted"
                      >
                        <span className="text-muted-foreground">{e.edge_type}</span>
                        <ArrowRight className="size-3 text-muted-foreground" />
                        <span className="font-medium text-foreground">{e.target_type}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {rels.incoming.length > 0 && (
                <div className="space-y-1">
                  <p className="text-[11px] font-medium text-muted-foreground">Incoming ({rels.incoming.length})</p>
                  <div className="flex flex-wrap gap-1.5">
                    {rels.incoming.map((e, i) => (
                      <button
                        key={`${e.source_type}-${e.edge_type}-${i}`}
                        type="button"
                        onClick={() => onSelectType(e.source_type)}
                        className="inline-flex items-center gap-1 rounded-md border px-2 py-1 font-mono text-[11px] hover:bg-muted"
                      >
                        <span className="font-medium text-foreground">{e.source_type}</span>
                        <ArrowRight className="size-3 text-muted-foreground" />
                        <span className="text-muted-foreground">{e.edge_type}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {rels.wildcard.length > 0 && (
                <div className="space-y-1">
                  <p className="text-[11px] font-medium text-muted-foreground">Wildcard ({rels.wildcard.length})</p>
                  <div className="flex flex-wrap gap-1.5">
                    {rels.wildcard.map((e, i) => (
                      <span
                        key={`${e.source_type}-${e.edge_type}-${e.target_type}-${i}`}
                        className="inline-flex items-center gap-1 rounded-md border border-dashed px-2 py-1 font-mono text-[11px] text-muted-foreground"
                      >
                        <span>{e.source_type}</span>
                        <ArrowRight className="size-3" />
                        <span className="text-foreground">{e.edge_type}</span>
                        <ArrowRight className="size-3" />
                        <span>{e.target_type}</span>
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </section>

        <section className="space-y-2">
          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={() => setShowJson((v) => !v)}
              className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground hover:text-foreground"
            >
              Raw stored JSON {showJson ? "▾" : "▸"}
            </button>
            <button
              type="button"
              onClick={copyJson}
              className="inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] text-muted-foreground hover:text-foreground"
            >
              {copied ? <Check className="size-3 text-emerald-500" /> : <Copy className="size-3" />}
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
          {showJson && (
            <pre
              className="max-h-80 overflow-auto rounded-md border bg-muted/40 p-3 font-mono text-[11px] leading-relaxed text-foreground"
              data-testid="ontology-raw-json"
            >
              {rawJson}
            </pre>
          )}
        </section>
      </div>
    </div>
  );
}

function OntologyGraphCanvas({
  data,
  schemas,
  selectedType,
  onSelectType,
  includeInheritance,
  includeRelationships,
  includeWildcards,
}: {
  data: RawOntologyData;
  schemas: readonly RawOntologySchema[];
  selectedType: string | null;
  onSelectType: (type: string | null) => void;
  includeInheritance: boolean;
  includeRelationships: boolean;
  includeWildcards: boolean;
}) {
  const { theme } = useHost();
  const layout = useMemo(
    () => layoutOntologyGraph(schemas, data.edges, { includeInheritance, includeRelationships, includeWildcards }),
    [schemas, data.edges, includeInheritance, includeRelationships, includeWildcards],
  );

  // Connected neighbor set for highlighting when a schema is selected.
  const connected = useMemo(() => {
    if (!selectedType) return null;
    const set = new Set<string>([selectedType]);
    for (const e of layout.edges) {
      if (e.source === selectedType) set.add(e.target);
      if (e.target === selectedType) set.add(e.source);
    }
    return set;
  }, [selectedType, layout.edges]);

  const rfNodes = useMemo<Node[]>(() => {
    const bandNodes: Node<DomainBandData>[] = layout.bands.map((band) => ({
      id: `__band__:${band.domain}`,
      type: "band",
      position: { x: band.x, y: band.y },
      data: { band },
      selectable: false,
      draggable: false,
      focusable: false,
      zIndex: -1,
      style: { width: band.width, height: band.height },
    }));
    const schemaNodes: Node<SchemaCardData>[] = layout.nodes.map((n) => ({
      id: n.id,
      type: "schema",
      position: { x: n.x, y: n.y },
      data: {
        schema: n.schema,
        wildcard: n.wildcard,
        selected: selectedType === n.id,
        dimmed: connected !== null && !connected.has(n.id),
      },
      zIndex: 10,
      style: { width: ONTOLOGY_NODE_W, height: ONTOLOGY_NODE_H },
    }));
    return [...bandNodes, ...schemaNodes];
  }, [layout.bands, layout.nodes, selectedType, connected]);

  const rfEdges = useMemo<Edge<OntologyEdgeData>[]>(() => {
    const posById = new Map(layout.nodes.map((n) => [n.id, n]));
    let inhCount = 0;
    let relCount = 0;
    for (const e of layout.edges) {
      if (e.inheritance) inhCount += 1;
      else relCount += 1;
    }
    return layout.edges.map((e) => {
      const touches = selectedType !== null && (e.source === selectedType || e.target === selectedType);
      const src = posById.get(e.source);
      const tgt = posById.get(e.target);
      let sourceHandle = "right-source";
      let targetHandle = "left-target";
      if (src && tgt) {
        if (e.source === e.target) {
          sourceHandle = "right-source";
          targetHandle = "top-target";
        } else if (src.x < tgt.x) {
          sourceHandle = "right-source";
          targetHandle = "left-target";
        } else if (src.x > tgt.x) {
          sourceHandle = "left-source";
          targetHandle = "right-target";
        } else if (src.y <= tgt.y) {
          sourceHandle = "bottom-source";
          targetHandle = "top-target";
        } else {
          sourceHandle = "top-source";
          targetHandle = "bottom-target";
        }
      }
      const stroke = e.inheritance ? "#f59e0b" : edgeColor(e.edgeTypes[0] ?? "");
      const showLabel = touches || (selectedType === null && (e.inheritance ? inhCount <= 20 : relCount <= 60));
      return {
        id: e.id,
        source: e.source,
        target: e.target,
        sourceHandle,
        targetHandle,
        type: "ontology",
        label: e.label,
        zIndex: touches ? 20 : 5,
        markerEnd: { type: MarkerType.ArrowClosed, color: stroke, width: 14, height: 14 },
        data: {
          inheritance: e.inheritance,
          edgeTypes: e.edgeTypes,
          highlighted: touches,
          dimmed: selectedType !== null && !touches,
          showLabel,
        },
      };
    });
  }, [layout.edges, layout.nodes, selectedType]);

  const onNodeClick = useCallback(
    (_: unknown, node: Node) => {
      if (node.type !== "schema" || node.id === "*") return;
      onSelectType(node.id);
    },
    [onSelectType],
  );

  return (
    <div className="h-full w-full" data-testid="ontology-graph-canvas">
      <ReactFlow
        nodes={rfNodes}
        edges={rfEdges}
        nodeTypes={NODE_TYPES}
        edgeTypes={EDGE_TYPES}
        onNodeClick={onNodeClick}
        onPaneClick={() => onSelectType(null)}
        fitView
        colorMode={theme === "dark" ? "dark" : "light"}
        fitViewOptions={{ padding: 0.16, maxZoom: 1 }}
        minZoom={0.15}
        maxZoom={2}
        proOptions={{ hideAttribution: true }}
      >
        <Background gap={20} size={1} />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  );
}

export function OntologyView({
  mode,
  onMode,
  initialType,
  onClose,
  onBrowseType,
  onSchemaDeleted,
  admin = false,
  lead,
  narrow,
}: {
  mode: OntologyViewMode;
  onMode: (next: OntologyViewMode) => void;
  initialType?: string | null;
  onClose: () => void;
  onBrowseType?: (type: string) => void;
  onSchemaDeleted?: (result: DeleteSchemaResult) => void;
  admin?: boolean;
  lead?: ReactNode;
  narrow: boolean;
}) {
  const q = useRawOntology(true);
  const data = q.data;
  const [query, setQuery] = useState("");
  const [domain, setDomain] = useState<string | null>(null);
  const [selectedType, setSelectedType] = useState<string | null>(initialType ?? null);
  const [showInheritance, setShowInheritance] = useState(true);
  const [showRelationships, setShowRelationships] = useState(true);
  const [showWildcards, setShowWildcards] = useState(false);

  const { requestDelete, dialog } = useDeleteSchemaDialog((result) => {
    if (result.mode === "permanent" && selectedType === result.type) {
      setSelectedType(null);
    }
    onSchemaDeleted?.(result);
  });

  const filtered = useMemo(
    () => (data ? filterRawSchemas(data.schemas, { query, domain }) : []),
    [data, query, domain],
  );

  const byDomain = useMemo(() => {
    const map = new Map<string, RawOntologySchema[]>();
    for (const s of filtered) {
      const list = map.get(s.domain) ?? [];
      list.push(s);
      map.set(s.domain, list);
    }
    return map;
  }, [filtered]);

  const activeSchema = useMemo(() => {
    if (!data) return null;
    if (selectedType) return data.schemas.find((s) => s.type === selectedType) ?? null;
    if (mode === "list") return filtered[0] ?? null;
    return null;
  }, [data, selectedType, mode, filtered]);

  const activeChildren = useMemo(
    () => (activeSchema && data ? activeChildSchemas(activeSchema.type, data.schemas) : []),
    [activeSchema, data],
  );

  const handleSelectType = useCallback((type: string | null) => {
    setSelectedType(type);
  }, []);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-testid="ontology-view" data-mode={mode}>
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2">
        {lead}
        <Database className="size-4 text-muted-foreground" />
        <h2 className="text-sm font-semibold">Ontology</h2>
        <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">Unfiltered</span>
        {data && (
          <span className="text-xs tabular-nums text-muted-foreground" data-testid="ontology-summary">
            {data.schemas.length} types · {data.domains.length} domains · {data.edges.length} edges
          </span>
        )}
        <span className="flex-1" />

        <div className="relative w-48 sm:w-56">
          <Search className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-muted-foreground" />
          <Input
            className="h-8 pl-8 text-xs"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter schemas, attrs…"
            aria-label="Filter ontology schemas"
            data-testid="ontology-filter"
          />
        </div>

        <div className="inline-flex rounded-md border bg-muted/40 p-0.5" role="group" aria-label="Ontology view mode">
          <button
            type="button"
            onClick={() => onMode("list")}
            aria-pressed={mode === "list"}
            className={cn(
              "inline-flex h-7 items-center gap-1.5 rounded px-2.5 text-xs font-medium transition-colors",
              mode === "list" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
            )}
            data-testid="ontology-list-mode"
          >
            <List className="size-3.5" />
            Sidebar view
          </button>
          <button
            type="button"
            onClick={() => onMode("graph")}
            aria-pressed={mode === "graph"}
            className={cn(
              "inline-flex h-7 items-center gap-1.5 rounded px-2.5 text-xs font-medium transition-colors",
              mode === "graph" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
            )}
            data-testid="ontology-graph-mode"
          >
            <Network className="size-3.5" />
            View in graph mode
          </button>
        </div>

        <button type="button" onClick={onClose} aria-label="Close Ontology view" className="rounded p-1 text-muted-foreground hover:text-foreground" data-testid="close-ontology">
          <X className="size-4" />
        </button>
      </header>

      {data && (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b bg-muted/20 px-3 py-1.5 text-xs">
          <button
            type="button"
            onClick={() => setDomain(null)}
            className={cn(
              "rounded-md border px-2 py-0.5 text-xs",
              domain === null ? "border-primary/50 bg-primary/10 font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            All ({data.schemas.length})
          </button>
          {data.domains.map((d) => {
            const count = data.schemas.filter((s) => s.domain === d).length;
            if (count === 0) return null;
            return (
              <button
                key={d}
                type="button"
                onClick={() => setDomain(domain === d ? null : d)}
                className={cn(
                  "rounded-md border px-2 py-0.5 text-xs",
                  domain === d ? "border-primary/50 bg-primary/10 font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {d} <span className="tabular-nums opacity-70">{count}</span>
              </button>
            );
          })}

          {mode === "graph" && (
            <>
              <span className="flex-1" />
              <label className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground">
                <input type="checkbox" checked={showInheritance} onChange={(e) => setShowInheritance(e.target.checked)} className="accent-primary" />
                CHILD_OF
              </label>
              <label className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground">
                <input type="checkbox" checked={showRelationships} onChange={(e) => setShowRelationships(e.target.checked)} className="accent-primary" />
                Edges
              </label>
              <label className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground">
                <input type="checkbox" checked={showWildcards} onChange={(e) => setShowWildcards(e.target.checked)} className="accent-primary" />
                Wildcard (*)
              </label>
            </>
          )}
        </div>
      )}

      {q.isPending ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          Reading raw ontology…
        </div>
      ) : q.isError ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-1 p-6 text-center text-sm text-muted-foreground">
          <p className="text-foreground">Couldn't read the ontology.</p>
          <p className="max-w-lg text-xs">{q.error instanceof Error ? q.error.message : String(q.error)}</p>
        </div>
      ) : !data || data.schemas.length === 0 ? (
        <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">No schemas stored in this graph yet.</div>
      ) : mode === "graph" ? (
        <div className="relative min-h-0 flex-1">
          <OntologyGraphCanvas
            data={data}
            schemas={filtered}
            selectedType={selectedType}
            onSelectType={handleSelectType}
            includeInheritance={showInheritance}
            includeRelationships={showRelationships}
            includeWildcards={showWildcards}
          />
          {activeSchema && (
            <aside
              className={cn(
                "absolute z-30 flex flex-col overflow-hidden bg-background/95 shadow-lg backdrop-blur",
                narrow ? "inset-0" : "bottom-3 right-3 top-3 w-96 max-w-[45%] rounded-lg border",
              )}
            >
              <RawSchemaInspector
                schema={activeSchema}
                edges={data.edges}
                childSchemas={activeChildren}
                admin={admin}
                onRequestDelete={requestDelete}
                onSelectType={(t) => handleSelectType(t)}
                onBrowseType={onBrowseType}
                onClose={() => handleSelectType(null)}
              />
            </aside>
          )}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          <div className={cn("min-h-0 overflow-y-auto border-r", narrow ? "w-full" : "w-72 shrink-0")} data-testid="ontology-list">
            {filtered.length === 0 ? (
              <p className="p-4 text-xs text-muted-foreground">No schemas match “{query}”.</p>
            ) : (
              data.domains
                .filter((d) => (byDomain.get(d)?.length ?? 0) > 0)
                .map((d) => {
                  const list = byDomain.get(d) ?? [];
                  return (
                    <div key={d} className="border-b py-2 last:border-b-0">
                      <p className="px-3 pb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                        {d} <span className="font-normal tabular-nums">({list.length})</span>
                      </p>
                      {list.map((s) => {
                        const active = activeSchema?.type === s.type;
                        return (
                          <button
                            key={s.type}
                            type="button"
                            onClick={() => handleSelectType(s.type)}
                            className={cn(
                              "flex h-8 w-full items-center gap-2 px-3 text-left text-xs hover:bg-muted/60",
                              active && "bg-muted font-medium text-foreground",
                            )}
                            data-testid="ontology-list-row"
                            data-schema-type={s.type}
                          >
                            <Dot type={s.type} />
                            <span className="flex-1 truncate font-mono">{s.type}</span>
                            {s.system && <span className="rounded border px-1 text-[9px] uppercase text-muted-foreground">sys</span>}
                            {s.deleted && <span className="rounded border border-destructive/40 px-1 text-[9px] uppercase text-destructive">del</span>}
                            <span className="text-[11px] tabular-nums text-muted-foreground">{s.count.toLocaleString()}</span>
                          </button>
                        );
                      })}
                    </div>
                  );
                })
            )}
          </div>
          {!narrow && (
            <div className="min-h-0 min-w-0 flex-1">
              {activeSchema ? (
                <RawSchemaInspector
                  schema={activeSchema}
                  edges={data.edges}
                  childSchemas={activeChildren}
                  admin={admin}
                  onRequestDelete={requestDelete}
                  onSelectType={(t) => handleSelectType(t)}
                  onBrowseType={onBrowseType}
                />
              ) : (
                <div className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">Pick a schema type to inspect its raw properties.</div>
              )}
            </div>
          )}
        </div>
      )}
      {dialog}
    </div>
  );
}

// strut/knowledge (plans/knowledge-app.md): everything the org knows, not
// only its Concepts. The sidebar is one search over every type and, under
// it, the ontology: each type and how many, opening its nodes (Concepts as
// the tree). The graph is the page, drawn round what was picked and
// following every link; "Types" over it ticks node types on and off. A tap
// on a node moves there: the graph is drawn round it, with its neighbours.
// The picked node floats on the right — its text, read with its parents'
// (the whole PARENT_OF path), and an admin's Edit to write it in place — the
// trail back along the bottom.
// `?input=node%3D<ref_id>` (or the older `concept%3D`) opens that node, and
// every pick is reported back so the host's address bar follows it. Narrow
// (a phone, a side panel), the sidebar and the graph take the page in turn.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, ArrowLeft, ArrowRight, ChevronRight, FlaskConical, History, Loader2, Moon, Network, PanelLeftClose, PanelLeftOpen, Plus, Search, Terminal, X } from "lucide-react";
import { useAppLink, useAppState, useHost, useToolInput } from "@strut/kit";
import { ConceptNodeIcon, edgeColor, MermaidDiagrams, NodeGraph, readableLabel } from "strut/views";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { useChanges, useClaimed, useConceptTree, useCycles, useOntology, useSchemaImpact, useSearch } from "./lib/read";
import { schemaDeleteGuard, type DeleteSchemaMode, type DeleteSchemaResult } from "./lib/schema-delete";
import { changesByConcept, waitingAcross } from "./lib/learning";
import { opening, pathToRoot, rowKey, TREE_TYPE } from "./lib/tree";
import {
  canGoBack,
  canGoForward,
  emptyHistory,
  isEditableTarget,
  jumpHistory,
  pushHistory,
  removeHistoryItem,
  removeHistoryWhere,
  stepHistory,
  updateHistoryItem,
  visibleTrail,
  type SelectionHistory,
} from "./lib/history";
import { isSystemType, matchEdgeTypes, matchNodeTypes, parseSearchQuery, typePlural } from "./lib/ontology";
import { Tree } from "./components/Tree";
import { TypeList } from "./components/TypeList";
import { TypesMenu } from "./components/TypesMenu";
import { NodeDetail } from "./components/NodeDetail";
import { CreateNodePanel } from "./components/NodeForm";
import { Changes } from "./components/Changes";
import { CyclesView } from "./components/Cycles";
import { ExperimentsView } from "./components/Experiments";
import { OntologyView, type OntologyViewMode } from "./components/OntologyView";
import { QueryView } from "./components/QueryView";
import { SchemaDeleteControls, useDeleteSchemaDialog } from "./components/DeleteSchemaDialog";
import { WaitingMenu } from "./components/WaitingMenu";
import { Dot, NodeRow, SectionLabel, type Picked } from "./components/bits";
import "./styles.css";

/** Narrower than this, the sidebar and the graph take the page in turn. */
const NARROW = 768;
/** The trail keeps this many steps. */
const TRAIL = 8;
/** Bookkeeping edges hidden by default on the graph, with per-node count indicators to toggle them. */
const DEFAULT_HIDDEN_EDGE_TYPES = ["ACCESSED", "ACCESSED_BY", "IN_RUN"] as const;

function useNarrow() {
  const [narrow, setNarrow] = useState(() => typeof window !== "undefined" && window.innerWidth < NARROW);
  useEffect(() => {
    const on = () => setNarrow(window.innerWidth < NARROW);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  return narrow;
}

/** An element's height, followed — a callback ref, since the element mounts after the graph is read. */
function useHeight<T extends HTMLElement>() {
  const [h, setH] = useState(0);
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: T | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!el) return;
    observer.current = new ResizeObserver(() => setH(el.clientHeight));
    observer.current.observe(el);
    setH(el.clientHeight);
  }, []);
  return [ref, h] as const;
}

/** What the box says, once typing pauses. */
function useTyped(text: string) {
  const [q, setQ] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setQ(text.trim()), 250);
    return () => clearTimeout(t);
  }, [text]);
  return q;
}

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <p className="flex items-center gap-1.5 border-b px-4 py-1.5 text-xs text-muted-foreground">
      <AlertCircle className="size-3.5 shrink-0" />
      {children}
    </p>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="flex h-full flex-col items-center justify-center gap-1 p-6 text-center text-sm text-muted-foreground">{children}</div>;
}

/** Admin-only Soft Delete / Permanently Delete controls for a type header in the sidebar. */
function TypeHeaderDeleteBar({
  type,
  onRequest,
}: {
  type: string;
  onRequest: (type: string, mode: DeleteSchemaMode) => void;
}) {
  const impact = useSchemaImpact(type, true);
  const guard = useMemo(() => schemaDeleteGuard({ type, impact: impact.data }), [type, impact.data]);
  return (
    <div className="border-b bg-muted/15 px-4 py-2">
      <SchemaDeleteControls type={type} guard={guard} onRequest={onRequest} compact />
    </div>
  );
}

// A page's ```mermaid block is a diagram here: the workspace page's map of
// its systems, a picture for a person and text for a model.
export default function App() {
  return (
    <MermaidDiagrams>
      <Knowledge />
    </MermaidDiagrams>
  );
}

function Knowledge() {
  const q = useConceptTree();
  const tree = q.data?.tree;
  const ontology = useOntology();
  const types = ontology.data?.types ?? [];
  const edgeTypes = ontology.data?.edgeTypes ?? [];
  const schemas = ontology.data?.schemas ?? [];
  /** The types a node may be made in: not a system type and not one another package keeps to itself. */
  const creatable = schemas.filter((s) => !s.keptBy && !isSystemType(s.type));
  const input = useToolInput<{ node?: string; concept?: string }>();
  const linked = input?.node ?? input?.concept;
  // Defer heavy background queries (all claimed concepts, dream cycles) on deep links until the tree is ready
  // so they never compete with loading the target node.
  const backgroundReady = !linked || Boolean(tree);
  // The learning loop: the dream's changes waiting on a person, and the claims not held.
  const proposed = useChanges();
  const claimed = useClaimed(backgroundReady);
  // What the dream learned, cycle by cycle: an admin's read (refused to anyone else, who sees no button).
  const cycles = useCycles(backgroundReady);
  /** Strut's own page shown to an admin: `proposal/list` reports it even when the claims layer is disabled (when `knowledge/cycles` errors). Creating, editing and deleting nodes are an admin's. */
  const admin = !!(proposed.data?.admin || cycles.data);
  const proposedFor = useMemo(() => changesByConcept(proposed.data?.proposals ?? [], tree), [proposed.data?.proposals, tree]);
  const waiting = useMemo(() => (tree ? waitingAcross(tree, proposedFor, claimed.data ?? []) : []), [tree, proposedFor, claimed.data]);
  const host = useHost();
  const link = useAppLink();
  const narrow = useNarrow();

  const [railOpen, setRailOpen] = useState(!narrow);
  useEffect(() => setRailOpen(!narrow), [narrow]);

  const [text, setText] = useState("");
  const [searchType, setSearchType] = useState<string | null>(null);
  const typed = useTyped(text);
  const parsedSearch = useMemo(() => parseSearchQuery(typed, types), [typed, types]);
  const searchKeyword = parsedSearch.keyword;
  const activeSearchType = searchType ?? parsedSearch.type;
  const search = useSearch(searchKeyword, { type: activeSearchType ?? undefined });
  const searching = searchKeyword.length > 1;
  const [openSearchType, setOpenSearchType] = useState<string | null>(null);
  const [openSearchEdge, setOpenSearchEdge] = useState<string | null>(null);
  useEffect(() => {
    setOpenSearchType(null);
    setOpenSearchEdge(null);
  }, [searchKeyword, activeSearchType]);
  const matchedNodeTypes = useMemo(() => (searching && !activeSearchType ? matchNodeTypes(types, searchKeyword) : []), [searching, activeSearchType, types, searchKeyword]);
  const matchedEdgeTypes = useMemo(() => (searching && !activeSearchType ? matchEdgeTypes(edgeTypes, searchKeyword) : []), [searching, activeSearchType, edgeTypes, searchKeyword]);
  const hits = search.data ?? [];
  const hitTypes = useMemo(() => {
    if (activeSearchType) return [];
    const m = new Map<string, number>();
    for (const h of search.data ?? []) m.set(h.node_type, (m.get(h.node_type) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }, [search.data, activeSearchType]);

  const clearSearchType = useCallback(() => {
    setSearchType(null);
    if (parsedSearch.type) setText(parsedSearch.keyword);
  }, [parsedSearch]);

  /** The picked node (in the card) and the node the graph is drawn round: every pick, a tap on the graph too, moves both. */
  const [sel, setSel] = useState<Picked | null>(null);
  const [centre, setCentre] = useState<string | null>(null);
  const [history, setHistory] = useState(() => emptyHistory<Picked>());
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [wide, setWide] = useState(false);
  /** The card is open (closing it keeps the pick marked on the graph). */
  const [card, setCard] = useState(false);
  /** The changes view in place of the graph: the tree between two moments, from the history. */
  const [changes, setChanges] = useState(false);
  /** What the dream learned in place of the graph: its recent cycles, each with its lessons and its diff. */
  const [dreams, setDreams] = useState(false);
  const [experiments, setExperiments] = useState(false);
  /** The unfiltered raw Ontology view in place of the graph (sidebar/list or graph mode). */
  const [ontologyMode, setOntologyMode] = useState<OntologyViewMode | null>(null);
  const [ontologyType, setOntologyType] = useState<string | null>(null);
  /** Admin-only read-only Cypher query console in place of the graph. */
  const [queryOpen, setQueryOpen] = useState(false);
  /** Creating a new node in the overlay panel. */
  const [creating, setCreating] = useState(false);
  /** The type open in the sidebar. */
  const [openType, setOpenType] = useState<string | null>(TREE_TYPE);
  /** The open tree rows, remembered per viewer; null until the viewer first folds or opens one. */
  const [openList, setOpenList, openState] = useAppState<string[] | null>("open", null);
  const open = useMemo(() => new Set(openList ?? tree?.roots.map((r) => rowKey([r])) ?? []), [openList, tree]);
  const [graphRef, graphH] = useHeight<HTMLElement>();

  const toggleRow = useCallback(
    (key: string) => {
      const next = new Set(open);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      setOpenList([...next]);
    },
    [open, setOpenList],
  );

  /** Move selection (and optionally graph centre) to `n`, syncing sidebar and host link. */
  const applySelection = useCallback(
    (n: Picked, opts: { from?: "link"; keepCentre?: boolean } = {}) => {
      setSel(n);
      if (!opts.keepCentre) setCentre(n.ref_id);
      if (n.node_type) setOpenType(n.node_type);
      if (n.node_type === TREE_TYPE && tree) {
        const above = opening(pathToRoot(tree, n.ref_id) ?? [n.ref_id]).filter((k) => !open.has(k));
        if (above.length) setOpenList([...open, ...above]);
      }
      if (opts.from !== "link" && linked !== n.ref_id) {
        try {
          void host.openLink(link({ node: n.ref_id }));
        } catch {
          // No identity (a host's own client): nothing to report to.
        }
      }
    },
    [tree, open, setOpenList, host, link, linked],
  );

  const handleSchemaDeleted = useCallback(
    (result: DeleteSchemaResult) => {
      const deletedType = result.type;
      setOpenType((cur) => (cur === deletedType ? null : cur));
      setSearchType((cur) => (cur === deletedType ? null : cur));
      setOpenSearchType((cur) => (cur === deletedType ? null : cur));
      setHidden((prev) => {
        if (!prev.has(deletedType)) return prev;
        const next = new Set(prev);
        next.delete(deletedType);
        return next;
      });
      const { history: nextHistory, current } = removeHistoryWhere(history, (entry) => entry.node_type === deletedType);
      setHistory(nextHistory);
      if (sel?.node_type === deletedType) {
        setCard(false);
        setWide(false);
        setSel(current);
        setCentre(current?.ref_id ?? null);
        try {
          void host.openLink(link(current ? { node: current.ref_id } : {}));
        } catch {
          // No identity: nothing to report to.
        }
      }
    },
    [history, sel, host, link],
  );

  const { requestDelete: requestDeleteSchema, dialog: deleteSchemaDialog } = useDeleteSchemaDialog(handleSchemaDeleted);

  const openOntology = useCallback(
    (mode: OntologyViewMode, type: string | null = null) => {
      setChanges(false);
      setDreams(false);
      setExperiments(false);
      setQueryOpen(false);
      setCreating(false);
      setOntologyType(type);
      setOntologyMode(mode);
      if (narrow) setRailOpen(false);
    },
    [narrow],
  );

  /** Pick `n`: into the card, the graph round it (unless `keepCentre`), the history, revealed in the sidebar, reported. */
  const pick = useCallback(
    (n: Picked, opts: { from?: "link"; quiet?: boolean; keepCentre?: boolean } = {}) => {
      setChanges(false);
      setDreams(false);
      setExperiments(false);
      setOntologyMode(null);
      setQueryOpen(false);
      setCreating(false);
      if (!opts.quiet) setCard(true);
      setHistory((h) => pushHistory(h, n));
      if (narrow) setRailOpen(false);
      applySelection(n, opts);
    },
    [narrow, applySelection],
  );

  // Select without re-centring so boxes stay in their spots until manually moved.
  const handleGraphSelect = useCallback((n: Picked) => pick(n, { keepCentre: true }), [pick]);
  const handleGraphDeselect = useCallback(() => {
    setSel(null);
    setCard(false);
  }, []);

  const navigateTo = useCallback(
    (next: { history: SelectionHistory<Picked>; item: Picked } | null) => {
      if (!next) return;
      setHistory(next.history);
      applySelection(next.item);
    },
    [applySelection],
  );

  const goBack = useCallback(() => navigateTo(stepHistory(history, -1)), [history, navigateTo]);
  const goForward = useCallback(() => navigateTo(stepHistory(history, 1)), [history, navigateTo]);
  const jumpTo = useCallback((idx: number) => navigateTo(jumpHistory(history, idx)), [history, navigateTo]);

  // Left / Right arrow keys step back and forward through selected node history.
  useEffect(() => {
    if (changes || dreams || experiments || ontologyMode || queryOpen || creating) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      if (isEditableTarget(e.target)) return;
      const stepped = stepHistory(history, e.key === "ArrowLeft" ? -1 : 1);
      if (!stepped) return;
      e.preventDefault();
      navigateTo(stepped);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [changes, dreams, experiments, ontologyMode, queryOpen, creating, history, navigateTo]);

  const trailItems = useMemo(() => visibleTrail(history, TRAIL), [history]);

  // A deep link opens its node (the card says so when it is gone); with none, the first root concept.
  useEffect(() => {
    if (!tree || !openState.loaded) return;
    if (linked) {
      if (sel?.ref_id === linked) return;
      const c = tree.nodes[linked];
      pick({ ref_id: linked, node_type: c ? TREE_TYPE : "", name: c?.name ?? "" }, { from: "link" });
      return;
    }
    const first = tree.roots[0] ?? tree.unplaced[0];
    // Narrow, the start opens on the graph: the card would take the page.
    if (!sel && !centre && first) pick({ ref_id: first, node_type: TREE_TYPE, name: tree.nodes[first]!.name }, { from: "link", quiet: narrow });
    // Only a new link or a fresh tree moves the selection.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tree, linked, openState.loaded]);

  const selPath = useMemo(() => (sel && tree?.nodes[sel.ref_id] ? (pathToRoot(tree, sel.ref_id) ?? [sel.ref_id]) : null), [sel, tree]);
  const selKey = selPath ? rowKey(selPath) : null;
  const onPath = useMemo(() => new Set(selPath ?? []), [selPath]);
  const total = types.reduce((n, t) => n + t.count, 0);

  const sidebar = (
    <aside className={cn("flex min-h-0 shrink-0 flex-col border-r", narrow ? "w-full" : "w-80")} data-testid="sidebar">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b px-4">
        <ConceptNodeIcon aria-hidden className="size-4 shrink-0 text-amber-500" />
        <h1 className="text-sm font-semibold">Knowledge</h1>
        {total > 0 && <span className="text-xs tabular-nums text-muted-foreground">{total.toLocaleString()} nodes</span>}
        <span className="flex-1" />
        {(q.isFetching || ontology.isFetching) && tree && <Loader2 className="size-4 animate-spin text-muted-foreground" />}
        {admin && creatable.length > 0 && (
          <button
            type="button"
            onClick={() => {
              setChanges(false);
              setDreams(false);
              setExperiments(false);
              setOntologyMode(null);
              setQueryOpen(false);
              setCreating(true);
              if (narrow) setRailOpen(false);
            }}
            className="inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs font-medium text-foreground hover:bg-muted"
            title="Create a new node"
            data-testid="new-node"
          >
            <Plus className="size-3.5" />
            New
          </button>
        )}
        <button type="button" aria-label="Hide the sidebar" onClick={() => setRailOpen(false)} className="rounded p-1 text-muted-foreground hover:text-foreground">
          <PanelLeftClose className="size-4" />
        </button>
      </header>
      <div className="shrink-0 space-y-2 border-b p-3">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
          <Input
            className="pl-8 pr-8"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={activeSearchType ? `Search ${typePlural(activeSearchType).toLowerCase()}…` : "Search people, docs, concepts…"}
            aria-label="Search everything"
          />
          {search.isFetching ? (
            <Loader2 className="pointer-events-none absolute right-2.5 top-2.5 size-4 animate-spin text-muted-foreground" />
          ) : text ? (
            <button
              type="button"
              onClick={() => setText("")}
              aria-label="Clear search"
              className="absolute right-2 top-2 rounded p-0.5 text-muted-foreground hover:text-foreground"
              data-testid="clear-search-text"
            >
              <X className="size-3.5" />
            </button>
          ) : null}
        </div>
        {types.length > 0 && (
          <div className="flex items-center gap-1.5">
            {activeSearchType && <Dot type={activeSearchType} />}
            <select
              value={activeSearchType ?? ""}
              onChange={(e) => {
                const next = e.target.value || null;
                setSearchType(next);
                if (!next && parsedSearch.type) setText(parsedSearch.keyword);
              }}
              aria-label="Filter by node type"
              data-testid="search-type-filter"
              className="flex h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs text-foreground shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <option value="">All node types</option>
              {types.map((t) => (
                <option key={t.type} value={t.type}>
                  {typePlural(t.type)} ({t.count.toLocaleString()})
                </option>
              ))}
            </select>
            {activeSearchType && (
              <button
                type="button"
                onClick={clearSearchType}
                aria-label="Clear node type filter"
                className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                data-testid="clear-search-type"
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {searching ? (
          <div className="space-y-3 p-2" data-testid="search-results">
            {matchedNodeTypes.length > 0 && (
              <div className="space-y-0.5" data-testid="search-node-types">
                <div className="px-2 pt-1">
                  <SectionLabel>Node types</SectionLabel>
                </div>
                {matchedNodeTypes.map((t) => {
                  const isOpen = openSearchType === t.type;
                  return (
                    <div key={t.type}>
                      <button
                        type="button"
                        onClick={() => setOpenSearchType(isOpen ? null : t.type)}
                        aria-expanded={isOpen}
                        className="flex h-9 w-full items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-muted/60"
                        title={t.description || undefined}
                        data-testid="search-node-type"
                      >
                        <ChevronRight className={cn("size-3.5 text-muted-foreground transition-transform duration-150", isOpen && "rotate-90")} />
                        <Dot type={t.type} />
                        <span className="flex-1 truncate font-medium">{typePlural(t.type)}</span>
                        <span className="text-xs tabular-nums text-muted-foreground">{t.count.toLocaleString()}</span>
                      </button>
                      {isOpen &&
                        (t.type === TREE_TYPE && tree ? (
                          <div className="pl-3">
                            <Tree
                              tree={tree}
                              open={open}
                              onToggle={toggleRow}
                              selectedKey={selKey}
                              onPath={onPath}
                              onSelect={(r) => pick({ ref_id: r.id, node_type: TREE_TYPE, name: tree.nodes[r.id]!.name })}
                            />
                          </div>
                        ) : (
                          <TypeList type={t.type} selected={sel?.ref_id ?? null} onSelect={(n) => pick(n)} />
                        ))}
                    </div>
                  );
                })}
              </div>
            )}
            {matchedEdgeTypes.length > 0 && (
              <div className="space-y-0.5" data-testid="search-edge-types">
                <div className="px-2 pt-1">
                  <SectionLabel>Edge types</SectionLabel>
                </div>
                {matchedEdgeTypes.map((e) => {
                  const isOpen = openSearchEdge === e.edge_type;
                  const color = edgeColor(e.edge_type);
                  return (
                    <div key={e.edge_type}>
                      <button
                        type="button"
                        onClick={() => setOpenSearchEdge(isOpen ? null : e.edge_type)}
                        aria-expanded={isOpen}
                        className="flex h-9 w-full items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-muted/60"
                        data-testid="search-edge-type"
                      >
                        <ChevronRight className={cn("size-3.5 text-muted-foreground transition-transform duration-150", isOpen && "rotate-90")} />
                        <span aria-hidden className="inline-block h-0.5 w-3 shrink-0 rounded-full" style={{ backgroundColor: color }} />
                        <span className="flex-1 truncate font-mono text-xs font-medium">{e.edge_type}</span>
                        <span className="text-xs tabular-nums text-muted-foreground">{e.triples.length}</span>
                      </button>
                      {isOpen && (
                        <div className="space-y-0.5 pb-1 pl-7 pr-2" data-testid="search-edge-triples">
                          {e.triples.map((tr, i) => {
                            const focusType = tr.source_type !== "*" ? tr.source_type : tr.target_type !== "*" ? tr.target_type : null;
                            return (
                              <button
                                key={`${tr.source_type}-${tr.target_type}-${i}`}
                                type="button"
                                onClick={() => openOntology("graph", focusType)}
                                className="flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-xs text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                                title="View in Ontology graph"
                              >
                                <span className="truncate font-mono text-foreground">{tr.source_type}</span>
                                <ArrowRight className="size-3 shrink-0 text-muted-foreground" />
                                <span className="truncate font-mono text-foreground">{tr.target_type}</span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            <div className="space-y-2" data-testid="search-nodes">
              {(matchedNodeTypes.length > 0 || matchedEdgeTypes.length > 0) && (search.data?.length ?? 0) > 0 && (
                <div className="px-2 pt-1">
                  <SectionLabel>Nodes</SectionLabel>
                </div>
              )}
              {search.isError && <p className="px-2 text-sm text-muted-foreground">Couldn't search the graph.</p>}
              {activeSearchType ? (
                <div className="flex flex-wrap items-center gap-1.5 px-1 pt-1">
                  <button type="button" onClick={clearSearchType} className="rounded-md border px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground">
                    All types
                  </button>
                  <span className="inline-flex items-center gap-1.5 rounded-md border border-primary/50 bg-primary/10 px-2 py-0.5 text-xs" data-testid="active-search-type">
                    <Dot type={activeSearchType} />
                    {activeSearchType} {search.data && <span className="tabular-nums text-muted-foreground">{hits.length}</span>}
                  </span>
                </div>
              ) : (
                hitTypes.length > 1 && (
                  <div className="flex flex-wrap gap-1.5 px-1 pt-1">
                    <button type="button" onClick={clearSearchType} className="rounded-md border border-primary/50 bg-primary/10 px-2 py-0.5 text-xs">
                      All <span className="tabular-nums text-muted-foreground">{search.data?.length ?? 0}</span>
                    </button>
                    {hitTypes.map(([t, c]) => (
                      <button
                        key={t}
                        type="button"
                        onClick={() => setSearchType(t)}
                        className="inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs hover:bg-muted/60"
                        data-testid={`search-hit-type-${t}`}
                      >
                        <Dot type={t} />
                        {t} <span className="tabular-nums text-muted-foreground">{c}</span>
                      </button>
                    ))}
                  </div>
                )
              )}
              {search.data && !matchedNodeTypes.length && !matchedEdgeTypes.length && !hits.length && (
                <p className="px-2 text-sm text-muted-foreground">
                  {activeSearchType ? `Nothing in ${typePlural(activeSearchType).toLowerCase()} matches “${searchKeyword}”.` : `Nothing matches “${searchKeyword}”.`}
                </p>
              )}
              {hits.map((h) => (
                <NodeRow key={h.ref_id} node={h} selected={sel?.ref_id === h.ref_id} onSelect={(n) => pick(n)} showType={!activeSearchType} />
              ))}
            </div>
          </div>
        ) : activeSearchType ? (
          <div className="py-2" data-testid="filtered-type-browse">
            <div className="flex items-center gap-2 px-4 pb-1 pt-1">
              <Dot type={activeSearchType} />
              <span className="flex-1 truncate text-xs font-medium uppercase tracking-wide text-muted-foreground">{typePlural(activeSearchType)}</span>
            </div>
            {admin && <TypeHeaderDeleteBar type={activeSearchType} onRequest={requestDeleteSchema} />}
            {activeSearchType === TREE_TYPE && tree ? (
              <div className="pl-3">
                <Tree
                  tree={tree}
                  open={open}
                  onToggle={toggleRow}
                  selectedKey={selKey}
                  onPath={onPath}
                  onSelect={(r) => pick({ ref_id: r.id, node_type: TREE_TYPE, name: tree.nodes[r.id]!.name })}
                />
              </div>
            ) : (
              <TypeList type={activeSearchType} selected={sel?.ref_id ?? null} onSelect={(n) => pick(n)} />
            )}
          </div>
        ) : (
          <nav className="py-2" aria-label="Ontology" data-testid="ontology">
            <div className="flex items-center justify-between px-4 pb-1 pt-1">
              <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Ontology</p>
              <button
                type="button"
                onClick={() => openOntology("graph")}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
                title="Open unfiltered Ontology in graph mode"
                data-testid="sidebar-ontology-graph"
              >
                <Network className="size-3" />
                View in graph mode
              </button>
            </div>
            {ontology.isPending && <p className="px-4 text-xs text-muted-foreground">Reading the ontology…</p>}
            {ontology.isError && <p className="px-4 text-xs text-muted-foreground">Couldn't read the ontology.</p>}
            {types.map((t) => {
              const isOpen = openType === t.type;
              return (
                <div key={t.type}>
                  <button
                    type="button"
                    onClick={() => setOpenType(isOpen ? null : t.type)}
                    aria-expanded={isOpen}
                    className="flex h-9 w-full items-center gap-2 px-3 text-left text-sm hover:bg-muted/60"
                    title={t.description || undefined}
                    data-testid="ontology-type"
                  >
                    <ChevronRight className={cn("size-3.5 text-muted-foreground transition-transform duration-150", isOpen && "rotate-90")} />
                    <Dot type={t.type} />
                    <span className="flex-1 font-medium">{typePlural(t.type)}</span>
                    <span className="text-xs tabular-nums text-muted-foreground">{t.count.toLocaleString()}</span>
                  </button>
                  {isOpen && (
                    <>
                      {admin && <TypeHeaderDeleteBar type={t.type} onRequest={requestDeleteSchema} />}
                      {t.type === TREE_TYPE && tree ? (
                        <div className="pl-3">
                          <Tree
                            tree={tree}
                            open={open}
                            onToggle={toggleRow}
                            selectedKey={selKey}
                            onPath={onPath}
                            onSelect={(r) => pick({ ref_id: r.id, node_type: TREE_TYPE, name: tree.nodes[r.id]!.name })}
                          />
                        </div>
                      ) : (
                        <TypeList type={t.type} selected={sel?.ref_id ?? null} onSelect={(n) => pick(n)} />
                      )}
                    </>
                  )}
                </div>
              );
            })}
          </nav>
        )}
      </div>
    </aside>
  );

  const showRail = !railOpen && (
    <button type="button" aria-label="Show the sidebar" onClick={() => setRailOpen(true)} className="flex h-9 items-center rounded-md border bg-background/95 px-2 text-muted-foreground shadow hover:text-foreground">
      <PanelLeftOpen className="size-4" />
    </button>
  );

  let canvas: React.ReactNode;
  if (changes) {
    canvas = <Changes tree={tree} narrow={narrow} onClose={() => setChanges(false)} lead={showRail} />;
  } else if (dreams) {
    canvas = <CyclesView tree={tree} onClose={() => setDreams(false)} lead={showRail} />;
  } else if (experiments && admin) {
    canvas = <ExperimentsView onClose={() => setExperiments(false)} lead={showRail} />;
  } else if (queryOpen && admin) {
    canvas = <QueryView onClose={() => setQueryOpen(false)} lead={showRail} />;
  } else if (ontologyMode) {
    canvas = (
      <OntologyView
        mode={ontologyMode}
        onMode={setOntologyMode}
        initialType={ontologyType}
        admin={admin}
        narrow={narrow}
        lead={showRail}
        onClose={() => setOntologyMode(null)}
        onSchemaDeleted={handleSchemaDeleted}
        onBrowseType={(t) => {
          setOntologyMode(null);
          setOpenType(t);
          setRailOpen(true);
        }}
      />
    );
  } else if (q.isPending) {
    canvas = (
      <Centered>
        <Loader2 className="size-4 animate-spin" />
        Reading the graph…
      </Centered>
    );
  } else if (q.isError) {
    canvas = (
      <Centered>
        <p className="text-foreground">Couldn't read the graph.</p>
        <p className="max-w-lg text-xs">{q.error instanceof Error ? q.error.message : String(q.error)}</p>
      </Centered>
    );
  } else if (!centre) {
    canvas = <Centered>{total ? "Pick something in the sidebar to start." : "Nothing in this graph yet."}</Centered>;
  } else {
    canvas = (
      <NodeGraph
        refId={centre}
        hiddenTypes={hidden}
        defaultHiddenEdgeTypes={DEFAULT_HIDDEN_EDGE_TYPES}
        selected={sel?.ref_id ?? null}
        height={Math.max(320, graphH)}
        className="rounded-none border-0"
        onSelect={handleGraphSelect}
        onDeselect={handleGraphDeselect}
      />
    );
  }

  return (
    <div className="flex h-screen w-full flex-col overflow-hidden bg-background text-foreground" data-testid="knowledge">
      {q.data?.truncated && <Notice>This graph is too big to read in full, so some concepts or links may be missing.</Notice>}
      <div className="flex min-h-0 flex-1">
        {railOpen && sidebar}
        {(!narrow || !railOpen) && (
          <main ref={graphRef} className="relative min-h-0 min-w-0 flex-1" data-testid="graph-pane">
            {canvas}

            {!changes && !dreams && !experiments && !ontologyMode && !queryOpen && (
              <div
                className={cn(
                  "absolute left-3 top-3 z-20 flex flex-wrap items-center gap-2",
                  sel && card && !wide && !narrow ? "right-[21.5rem]" : "right-3",
                )}
              >
                {showRail}
                {types.length > 1 && centre && <TypesMenu types={types} hidden={hidden} onHidden={setHidden} />}
                {tree && waiting.length > 0 && <WaitingMenu waiting={waiting} onOpen={(w) => pick({ ref_id: w.id, node_type: TREE_TYPE, name: w.name })} />}
                <button
                  type="button"
                  onClick={() => openOntology("graph")}
                  className="flex h-9 items-center gap-1.5 rounded-md border bg-background/95 px-2.5 text-sm text-muted-foreground shadow hover:text-foreground"
                  title="Unfiltered raw Ontology stored in the graph (sidebar view and graph mode)"
                  data-testid="open-ontology"
                >
                  <Network className="size-4" />
                  Ontology
                </button>
                <button
                  type="button"
                  onClick={() => setChanges(true)}
                  className="flex h-9 items-center gap-1.5 rounded-md border bg-background/95 px-2.5 text-sm text-muted-foreground shadow hover:text-foreground"
                  title="What changed in the Concept tree, between two moments"
                  data-testid="open-changes"
                >
                  <History className="size-4" />
                  Changes
                </button>
                {cycles.data && (
                  <button
                    type="button"
                    onClick={() => setDreams(true)}
                    className="flex h-9 items-center gap-1.5 rounded-md border bg-background/95 px-2.5 text-sm text-muted-foreground shadow hover:text-foreground"
                    title="What the dream learned, cycle by cycle: what people said, the claims, and what changed"
                    data-testid="open-cycles"
                  >
                    <Moon className="size-4" />
                    Learned
                  </button>
                )}
                {admin && (
                  <button
                    type="button"
                    onClick={() => setExperiments(true)}
                    className="flex h-9 items-center gap-1.5 rounded-md border bg-background/95 px-2.5 text-sm text-muted-foreground shadow hover:text-foreground"
                    title="Run a set of tasks on branches and compare them"
                    data-testid="open-experiments"
                  >
                    <FlaskConical className="size-4" />
                    Experiments
                  </button>
                )}
                {admin && (
                  <button
                    type="button"
                    onClick={() => {
                      setChanges(false);
                      setDreams(false);
                      setExperiments(false);
                      setOntologyMode(null);
                      setCreating(false);
                      setQueryOpen(true);
                    }}
                    className="flex h-9 items-center gap-1.5 rounded-md border bg-background/95 px-2.5 text-sm text-muted-foreground shadow hover:text-foreground"
                    title="Run read-only Cypher debugging queries (admin only)"
                    data-testid="open-query"
                  >
                    <Terminal className="size-4" />
                    Query
                  </button>
                )}
              </div>
            )}

            {!changes && !dreams && !experiments && !ontologyMode && !queryOpen && history.entries.length > 1 && (
              <div className="absolute bottom-3 left-1/2 z-10 flex max-w-[70%] -translate-x-1/2 items-center gap-1.5 rounded-lg border bg-background/95 px-2 py-1.5 text-xs shadow-lg backdrop-blur" data-testid="trail">
                <button
                  type="button"
                  aria-label="Back"
                  title="Back (←)"
                  disabled={!canGoBack(history)}
                  onClick={goBack}
                  className="rounded p-1 text-muted-foreground hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
                  data-testid="trail-back"
                >
                  <ArrowLeft className="size-3.5" />
                </button>
                <button
                  type="button"
                  aria-label="Forward"
                  title="Forward (→)"
                  disabled={!canGoForward(history)}
                  onClick={goForward}
                  className="rounded p-1 text-muted-foreground hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
                  data-testid="trail-forward"
                >
                  <ArrowRight className="size-3.5" />
                </button>
                <div className="flex min-w-0 items-center gap-1 overflow-hidden text-muted-foreground">
                  {trailItems.map(({ item: t, index: idx }, i) => (
                    <span key={`${t.ref_id}-${idx}`} className="flex min-w-0 items-center gap-1">
                      {i > 0 && <span>›</span>}
                      <button
                        type="button"
                        onClick={() => jumpTo(idx)}
                        aria-current={idx === history.index ? "step" : undefined}
                        className={cn(
                          "inline-flex min-w-0 items-center gap-1 truncate hover:text-foreground",
                          idx === history.index && "font-medium text-foreground",
                          idx > history.index && "opacity-60",
                        )}
                      >
                        {t.node_type && <Dot type={t.node_type} />}
                        {readableLabel(t.name) || t.ref_id.slice(0, 8)}
                      </button>
                    </span>
                  ))}
                </div>
              </div>
            )}

            {!changes && !dreams && !experiments && !ontologyMode && !queryOpen && creating && admin && creatable.length > 0 && (
              <section
                className={cn(
                  "absolute z-40 flex flex-col overflow-hidden bg-background",
                  narrow ? "inset-0" : "inset-3 rounded-lg border shadow-lg",
                )}
                data-testid="create-pane"
              >
                <CreateNodePanel
                  schemas={creatable}
                  defaultType={openType ?? undefined}
                  onCreated={(n) => {
                    setCreating(false);
                    pick(n);
                  }}
                  onClose={() => setCreating(false)}
                />
              </section>
            )}

            {!changes && !dreams && !experiments && !ontologyMode && !queryOpen && !creating && sel && card && (
              <section
                className={cn(
                  "absolute z-30 flex flex-col overflow-hidden bg-background",
                  // Narrow, the card takes the page (Back returns to the graph). Otherwise it floats beside
                  // the graph, and opened wide (docs, checks, tests, history) it covers it: Less brings it back.
                  narrow ? "inset-0" : wide ? "inset-3 rounded-lg border shadow-lg" : "right-3 top-3 max-h-[calc(100%-4.5rem)] w-80 max-w-[60%] rounded-lg border bg-background/95 shadow-lg backdrop-blur",
                )}
                data-testid="node-pane"
              >
                <div className="min-h-0 overflow-y-auto">
                  <NodeDetail
                    key={sel.ref_id}
                    id={sel.ref_id}
                    tree={tree}
                    schemas={schemas}
                    path={selPath ?? undefined}
                    wide={wide || narrow}
                    onWide={setWide}
                    narrow={narrow}
                    onSelect={(n) => pick(n)}
                    onClose={() => setCard(false)}
                    onUpdated={(u) => {
                      setSel(u);
                      setHistory((h) => updateHistoryItem(h, u));
                    }}
                    onDeleted={(refId) => {
                      setCard(false);
                      setWide(false);
                      const { history: next, current } = removeHistoryItem(history, refId);
                      setHistory(next);
                      setSel(current);
                      setCentre(current?.ref_id ?? null);
                      try {
                        void host.openLink(link(current ? { node: current.ref_id } : {}));
                      } catch {
                        // No identity: nothing to report to.
                      }
                    }}
                    changes={proposedFor.get(sel.ref_id)}
                    admin={admin}
                  />
                </div>
              </section>
            )}
          </main>
        )}
      </div>
      {deleteSchemaDialog}
    </div>
  );
}

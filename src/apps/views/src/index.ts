/**
 * strut/views (plans/apps.md §3.3): strut's components for its own concepts
 * — a run, its events, an agent's transcript, a workflow's `input:` block, a
 * graph node — as an app other apps import:
 *
 *   import { RunTimeline, RunGraph, LaunchForm } from "strut/views";
 *
 * The import compiles these sources into the importing app's document,
 * tree-shaken (§3.4), and they run as that app: every read or launch is a
 * step on ITS grants — `grants.workflows` for the run views, ArtifactView and
 * WalkthroughPlayer (a run's files, `run/files`) and LaunchForm,
 * `graph/graph-get-batched`, `graph/graph-edges` (RunGraph), `graph/graph-neighbors`
 * and `graph/graph-search` in `grants.steps` for the graph views, `sheets/get-values` for SheetView
 * over a Google sheet; SpotCheck reads `run/provenance`, on the run's workflow; ConceptDiff reads
 * `history/read` (and `proposal/get` + `graph/graph-get-batched` for a proposal); TaskForm only draws a task's answer
 * schema — the page's `useTask().submit` sends it; PrdCard only draws a Requirements card — its `onGo` sends the message (its package's `submit` in grants.steps); PlanChart only draws a plan's items (`job/plan`'s); WorkerPage, WorkerTask, TaskPhotos and TaskReplyView (a workflow's reply after an answer: its package's `history` and `file`) are a worker app's pieces
 * (`worker: <package>` in app.yaml, with that package's `next`, `submit` and `skip` in grants.steps, and `camera` in `permissions:` for a photo). The folds they draw are
 * `@strut/kit`'s. Its own page is the gallery: every component over fixtures
 * but MermaidDiagram, which would put Mermaid (2.85 MB) in the gallery's
 * document — an app that draws diagrams wraps itself in MermaidDiagrams and
 * carries it; one that does not carries none of it.
 */
export { RunStatus } from "./components/RunStatus";
export { RunList, type RunListProps } from "./components/RunList";
export { RunTimeline, type RunTimelineProps } from "./components/RunTimeline";
export { Transcript, type TranscriptProps } from "./components/Transcript";
export { LaunchForm, type LaunchFormProps, type InputField } from "./components/LaunchForm";
export { TaskForm, type TaskFormProps } from "./components/TaskForm";
export { workerHeading } from "./lib/heading";
export { WorkerPage, WorkHome, WorkerTask, TaskPhotos, TaskReplyView, PayPill, PayInfo, taskAsk, shownFields, isInternalKey, satsText, typeLabel, type WorkerPageProps, type WorkerTaskProps, type TaskPhotosProps } from "./components/WorkerTask";
export { ArtifactView, type ArtifactViewProps, type RunFile } from "./components/ArtifactView";
export { ZoomImage, type ZoomImageProps, type ImageNavigation } from "./components/ZoomImage";
export { WalkthroughPlayer, WalkthroughStep, type WalkthroughPlayerProps, type WalkthroughMode } from "./components/WalkthroughPlayer";
export { DocumentView, SafeHtml, type DocumentViewProps, type DocumentKind, type SafeHtmlProps } from "./components/DocumentView";
export { MermaidDiagram, MermaidDiagrams, type MermaidDiagramProps } from "./components/MermaidDiagram";
export { RunHealth, type RunHealthProps } from "./components/RunHealth";
export { WorkProducts, type WorkProductsProps, type WorkProductRenderer, type WorkProductRendererProps } from "./components/WorkProducts";
export { PrdCard, type PrdCardProps, type PrdOptionPoints } from "./components/PrdCard";
export { ActionRequiredCard, type ActionRequiredCardProps } from "./components/ActionRequiredCard";
export { PlanChart, type PlanChartProps } from "./components/PlanChart";
export {
  PrMergePlanCard,
  updatePrPrompt,
  updateWavePrompt,
  type PrMergePlanCardProps,
  type PrMergePlanGroup,
  type PrMergePlanWave,
  type PrMergePlanItem,
  type PrMergePlanBlocker,
  type PrMergePlanError,
} from "./components/PrMergePlanCard";
export { NodeCard, type NodeCardProps } from "./components/NodeCard";
export { SheetView, SHEETS_STEP, SHEET_INTERVAL_MS, type SheetViewProps } from "./components/SheetView";
export { SpotCheck, type SpotCheckProps } from "./components/SpotCheck";
export { ConceptDiff, PageDiff, PageView, CONCEPT_STATUS, type ConceptDiffProps } from "./components/ConceptDiff";
export { ConceptNodeIcon, type ConceptNodeIconProps } from "./components/ConceptNodeIcon";
export { SeededConceptIcon, seededConceptTooltip, type SeededConceptIconProps } from "./components/SeededConceptIcon";
export {
  HISTORY_STEP, PROPOSAL_GET_STEP, NoHistoryError, readLog, readPage, readDiff, readEntry, readProposalEntry, readBranches, commitReads, compareReads,
  type HistoryCommit, type HistoryBranch, type ProposalRecord,
} from "./lib/history";
export {
  PROVENANCE_STEP, subjectLabel, momentPhrase, landmarks,
  type Provenance, type ProvenanceMoment, type ProvenanceSubject, type ProvenanceCall,
} from "./lib/provenance";
export { NodeSearch, type NodeSearchProps } from "./components/NodeSearch";
export { NodeGraph, type NodeGraphProps, type ProposedNode } from "./components/NodeGraph";
export { RunGraph, type RunGraphSelection } from "./components/run-graph/RunGraph";
export { RunGraphNodeReader, NodeReaderBody } from "./components/run-graph/NodeReader";
export { AgentTrace, AGENT_TRACE_INTERVAL_MS, type AgentTraceProps } from "./components/agent-trace/AgentTrace";
export {
  TraceTimeline,
  type TraceTimelineProps,
  type InspectorTarget,
  type TimelineFilter,
  type TraceClaim,
  type TraceDeliverable,
  type TraceProposal,
  type InjectedConcept,
} from "./components/agent-trace/TraceTimeline";
export { TraceInspector, type TraceInspectorProps } from "./components/agent-trace/TraceInspector";
export {
  deriveTelemetry,
  deriveWalkGraph,
  formatOverviewEntries,
  parsePayloadForOverview,
  popNavHistory,
  pushNavHistory,
  type OverviewEntry,
  type OverviewValueKind,
  type SessionTelemetry,
  type WalkGraphEdge,
  type WalkGraphLayout,
  type WalkGraphNode,
} from "./components/agent-trace/inspector-model";
export {
  findActiveReplaySpan,
  findFirstCompactionSpan,
  groupHarnessSteps,
  hasRecentWorkText,
  inspectorTargetKey,
  interleaveCompactions,
  isPlumbingStep,
  PLUMBING_STEP_TYPES,
  type ActiveReplaySpan,
  type HarnessTimelineEntry,
} from "./components/agent-trace/timeline-model";
export {
  parsePartialJson, turnTooltip, turnSummaryLine, conceptTooltip, harnessStepTooltip, unwrapReplyText,
} from "./components/agent-trace/tooltip";
export { snapshotHtml, downloadHtml, fileName } from "./components/agent-trace/snapshot";
export { createReplayClock, type ReplayClock } from "./lib/replay-clock";
export { WalkView, WALK_VIEW_INTERVAL_MS, type WalkViewProps, type WalkViewMode } from "./components/walk/WalkView";
export { RunGraphReader } from "./components/run-graph/reader";
export { useNode, useNeighbors, useGraphSearch, getNodes, getNeighbors, getEdges, type GraphNode, type GraphNeighbor, type GraphHit, type GraphEdges } from "./lib/graph";
export { displayActor } from "./lib/format";
export { nodeColor, edgeColor, runGraphColorMap, isProvenanceType } from "./lib/colors";
export { detectBodyKind, formatJsonValue, humanizeKey, readableLabel, readableText, readableValue } from "./lib/readable";
export {
  fromGetValues, fromFile, fromRows, diffTables, resolveSources, parseCsv, parseCell, cellA1, columnLetters, spreadsheetRef,
  type SheetBook, type SheetTable, type SheetCell, type SheetChanges, type CellRef,
} from "./lib/sheet";

// The conversation's artifacts and its trace, beside the thread (Hive's
// org-chat ArtifactPanel): docked on wide screens, a drawer over the thread
// on narrow ones. Two tabs at its top. Artifacts opens on an INDEX: what
// each job made under the job's title, and what Jamie made itself. One
// open, ← goes back to the index and its title is a dropdown of the others.
// Trace replays the whole conversation, every job it started included
// (./ConversationTrace). The Concepts each run read are in the thread,
// under the turn and the job's plan (Concepts.tsx), not here. What its
// card hands to the host (a page, markdown, text, a PDF, an app, a link) a
// click hands there too, as in the thread, rather than opening here.
import { useMemo, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Bot, ChevronDown, Maximize2, Minimize2, RotateCw, X } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useHost, useUiBase } from "@strut/kit";
import type { InspectorTarget } from "strut/views";
import { cn } from "@/lib/utils";
import { artifactShareUrl, galleryPosition, placeArtifact, servedPathOf } from "../lib/artifacts";
import { groupDeliverables, type ConversationDeliverable, type ConversationTraceNode, type TraceRun } from "../lib/trace";
import { ArtifactCard, artifactLook, ShareArtifactButton, type ArtifactGallery, type ArtifactIcon, type TurnRuns } from "./ArtifactCard";
import { ConversationTrace } from "./ConversationTrace";
import { IconButton } from "./bits";

/** What the panel shows: the artifacts' index, one deliverable by its key, or the trace. */
export type PanelView = "index" | "trace" | `artifact:${string}`;

export interface ConversationPanelProps {
  view: PanelView;
  onViewChange: (view: PanelView) => void;
  onClose: () => void;
  narrow: boolean;
  conversation: string;
  live: boolean;
  deliverables: readonly ConversationDeliverable[];
  runs: TurnRuns;
  /** Every run of the conversation, oldest first (`conversationRuns`): the trace count. */
  trace: readonly TraceRun[];
  /** Causal conversation trace tree (`conversationTraceTree`): the redesigned Trace timeline. */
  traceTree?: readonly ConversationTraceNode[];
  /** Whether older turns exist before the currently loaded conversation window. */
  hasOlder?: boolean;
  /** True while an older page of conversation turns is loading. */
  loadingOlder?: boolean;
  /** Load the next older page of conversation turns. */
  loadOlder?: () => void | Promise<void>;
  /** Controlled Expanded View state (hides chat pane in Trace view). */
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
}

/** A deliverable's key in the panel: the same one the thread gives its card. */
export function deliverableKey(d: ConversationDeliverable): string {
  return `${d.item.job ?? ""}:${d.item.artifact.id}`;
}

/** One line of the index or the title dropdown. */
interface Entry {
  view: PanelView;
  title: string;
  word: string;
  summary?: string;
  Icon: ArtifactIcon;
  live?: boolean;
  /** A click hands it to the host (beside the chat, or a tab) instead. */
  href?: string;
  external?: boolean;
}

export function ConversationPanel({
  view,
  onViewChange,
  onClose,
  narrow,
  conversation,
  live,
  deliverables,
  runs,
  trace,
  traceTree,
  hasOlder,
  loadingOlder,
  loadOlder,
  expanded,
  onExpandedChange,
}: ConversationPanelProps) {
  const [artifactWide, setArtifactWide] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [localTraceModal, setLocalTraceModal] = useState(false);
  const [selectedTarget, setSelectedTarget] = useState<InspectorTarget | null>(null);
  const traceModalOpen = view === "trace" && (expanded !== undefined ? expanded : localTraceModal);
  const setTraceModalOpen = (next: boolean) => {
    if (onExpandedChange) onExpandedChange(next);
    else setLocalTraceModal(next);
  };
  const qc = useQueryClient();
  const host = useHost();
  const uiBase = useUiBase();
  /** Open an entry: here, or the host's when its card hands it over (closing
   *  this panel for host side-pane links so two panels don't stack). */
  const openEntry = (e: Entry) => {
    if (e.href) {
      void host.openLink(e.href);
      if (!e.external) onClose();
      return;
    }
    onViewChange(e.view);
  };

  const groups = useMemo(() => groupDeliverables(deliverables), [deliverables]);
  const made = useMemo(
    () =>
      groups.map((g) => ({
        ...g,
        entries: g.items.map((d): Entry => {
          const { Icon, word, href, external } = artifactLook(d.item.artifact, runs);
          return {
            view: `artifact:${deliverableKey(d)}`,
            title: d.item.artifact.title,
            word,
            ...(d.item.artifact.summary ? { summary: d.item.artifact.summary } : {}),
            Icon,
            ...(href ? { href, ...(external ? { external } : {}) } : {}),
          };
        }),
      })),
    [groups, runs],
  );
  const entries = made.flatMap((g) => g.entries);
  const open = entries.find((e) => e.view === view);
  const openDeliverable = view.startsWith("artifact:") ? deliverables.find((d) => `artifact:${deliverableKey(d)}` === view) : undefined;
  const openPlace = openDeliverable ? placeArtifact(openDeliverable.item.artifact, runs) : undefined;
  const openIsImage = openPlace?.show === "file" && openPlace.kind === "image";
  const imageEntries = useMemo(
    () =>
      groups.flatMap((g) => g.items).flatMap((d) => {
        const p = placeArtifact(d.item.artifact, runs);
        if (p.show !== "file" || p.kind !== "image") return [];
        const path = servedPathOf(d.item.artifact.url);
        return [{ key: deliverableKey(d), ...(path ? { path } : {}), title: d.item.artifact.title }];
      }),
    [groups, runs],
  );
  const openGalleryPos = openDeliverable && openIsImage ? galleryPosition(imageEntries, deliverableKey(openDeliverable)) : null;
  const openGallery: ArtifactGallery | undefined = openGalleryPos
    ? {
        index: openGalleryPos.index,
        count: openGalleryPos.count,
        ...(openGalleryPos.prevKey ? { onPrev: () => onViewChange(`artifact:${openGalleryPos.prevKey!}`) } : {}),
        ...(openGalleryPos.nextKey ? { onNext: () => onViewChange(`artifact:${openGalleryPos.nextKey!}`) } : {}),
        ...(openGalleryPos.links.length > 1 ? { links: openGalleryPos.links } : {}),
      }
    : undefined;
  const openShareUrl = openDeliverable ? artifactShareUrl(openDeliverable.item.artifact, uiBase) : null;
  const canReloadOpen = !!openPlace && openPlace.show !== "content";
  const reloadOpen = () => {
    void qc.invalidateQueries({ queryKey: ["strut"] });
    if (openDeliverable?.item.job) {
      void qc.invalidateQueries({ queryKey: ["assistant", "job", openDeliverable.item.job] });
    }
    setReloadKey((n) => n + 1);
  };

  const sizeAndClose = (
    <div className="ml-auto flex shrink-0 items-center gap-1">
      {open && canReloadOpen && (
        <IconButton label="Reload" onClick={reloadOpen} className="size-7 [&_svg]:size-4">
          <RotateCw />
        </IconButton>
      )}
      {open && openShareUrl && (
        <ShareArtifactButton
          url={openShareUrl}
          title={open.title}
          iconClassName="size-4"
          className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        />
      )}
      {view === "trace" ? (
        <IconButton
          label={traceModalOpen ? "Return to sidebar" : "Expand trace"}
          onClick={() => setTraceModalOpen(!traceModalOpen)}
          className="size-7 [&_svg]:size-4"
        >
          {traceModalOpen ? <Minimize2 /> : <Maximize2 />}
        </IconButton>
      ) : (
        !narrow && (
          <IconButton
            label={artifactWide ? "Standard width" : "Wider panel"}
            onClick={() => setArtifactWide(!artifactWide)}
            className="size-7 [&_svg]:size-4"
          >
            {artifactWide ? <Minimize2 /> : <Maximize2 />}
          </IconButton>
        )
      )}
      <IconButton label="Close panel" onClick={onClose} className="size-7 [&_svg]:size-4">
        <X />
      </IconButton>
    </div>
  );

  let header: ReactNode;
  let body: ReactNode;
  if (open) {
    const others = entries.filter((e) => e.view !== open.view);
    header = (
      <div className="flex h-11 shrink-0 items-center gap-1.5 border-b pl-1.5 pr-2">
        <IconButton label="All artifacts" onClick={() => onViewChange("index")} className="size-7 [&_svg]:size-4">
          <ArrowLeft />
        </IconButton>
        <open.Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        {others.length === 0 ? (
          <h2 className="min-w-0 truncate px-0.5 text-sm font-medium">{open.title}</h2>
        ) : (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                data-testid="panel-switcher"
                className="-ml-0.5 flex min-w-0 cursor-pointer items-center gap-1 rounded px-1.5 py-1 text-sm font-medium transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <span className="truncate">{open.title}</span>
                <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-80 max-w-[calc(100vw-2rem)]">
              {others.map((e) => (
                <SwitcherItem key={e.view} entry={e} onSelect={() => openEntry(e)} />
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <span className="shrink-0 text-xs text-muted-foreground">{open.word}</span>
        {open.live && <LiveDot />}
        {sizeAndClose}
      </div>
    );
    body = openDeliverable && (
      <div className="h-full overflow-y-auto p-3" data-testid="panel-artifact">
        <ArtifactCard
          key={openIsImage ? `image:${reloadKey}` : `${view}:${reloadKey}`}
          artifact={openDeliverable.item.artifact}
          runs={runs}
          conversation={conversation}
          defaultOpen
          bare
          {...(openGallery ? { gallery: openGallery } : {})}
          {...(openDeliverable.item.job ? { job: openDeliverable.item.job } : {})}
        />
      </div>
    );
  } else {
    header = (
      <div className="flex h-11 shrink-0 items-center gap-1 border-b pl-2 pr-2">
        <div role="tablist" aria-label="Conversation panel" className="flex min-w-0 items-center gap-1">
          <PanelTab selected={view !== "trace"} onSelect={() => onViewChange("index")} testId="panel-tab-artifacts">
            Artifacts
            <span className="text-xs tabular-nums text-muted-foreground">{entries.length}</span>
          </PanelTab>
          <PanelTab selected={view === "trace"} onSelect={() => onViewChange("trace")} testId="panel-tab-trace">
            Trace
            <span className="text-xs tabular-nums text-muted-foreground">{trace.length}</span>
            {live && <LiveDot />}
          </PanelTab>
        </div>
        {sizeAndClose}
      </div>
    );
    body = view === "trace" ? (
      traceModalOpen ? (
        <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center" data-testid="trace-modal-placeholder">
          <p className="text-xs text-muted-foreground">Trace is open in expanded view.</p>
          <button
            type="button"
            onClick={() => setTraceModalOpen(false)}
            className="cursor-pointer rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
          >
            Return to sidebar
          </button>
        </div>
      ) : (
        <ConversationTrace
          tree={traceTree ?? []}
          live={live}
          conversation={conversation}
          hasOlder={hasOlder}
          loadingOlder={loadingOlder}
          loadOlder={loadOlder}
          expanded={false}
          selectedTarget={selectedTarget}
          onSelectTarget={setSelectedTarget}
        />
      )
    ) : (
      <div className="h-full overflow-y-auto px-2 pb-4" data-testid="panel-index">
        {entries.length === 0 && (
          <p className="py-12 text-center text-xs text-muted-foreground">{live ? "Nothing made yet: it shows here once it is." : "This conversation hasn't made anything yet."}</p>
        )}
        {made.map((g) => (
          <IndexGroup key={g.key} label={g.label} count={g.entries.length} job={g.key !== "jamie"}>
            {g.entries.map((e) => (
              <IndexRow key={e.view} entry={e} onOpen={() => openEntry(e)} />
            ))}
          </IndexGroup>
        ))}
      </div>
    );
  }

  return (
    <>
      {narrow && (
        <button
          type="button"
          aria-label="Close panel"
          onClick={onClose}
          className="absolute inset-0 z-20 bg-black/40"
          data-testid="panel-scrim"
        />
      )}
      <aside
        aria-label={view === "trace" ? "Trace" : "Artifacts"}
        className={cn(
          "flex min-h-0 flex-col bg-background",
          narrow
            ? "absolute inset-y-0 right-0 z-30 w-[92%] max-w-xl border-l shadow-xl"
            : artifactWide && view !== "trace"
              ? "w-[min(58vw,780px)] shrink-0 border-l"
              : "w-[min(44vw,520px)] shrink-0 border-l",
        )}
        data-testid="conversation-panel"
        data-view={view}
        data-expanded={view === "trace" ? (traceModalOpen ? "true" : "false") : (artifactWide ? "true" : "false")}
      >
        {header}
        <div className="min-h-0 flex-1 overflow-hidden">{body}</div>
      </aside>
      <Dialog open={traceModalOpen} onOpenChange={setTraceModalOpen}>
        <DialogContent
          showCloseButton={false}
          data-testid="trace-modal"
          className="flex h-[90vh] max-h-[90vh] w-[95vw] max-w-[95vw] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(95vw,1440px)]"
        >
          <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b px-4">
            <div className="flex min-w-0 items-center gap-2">
              <DialogTitle className="text-sm font-medium">Trace</DialogTitle>
              <DialogDescription className="sr-only">
                Expanded conversation trace timeline, span inspector, and graph replay.
              </DialogDescription>
              <span className="rounded-full bg-muted px-2 py-0.5 text-xs tabular-nums text-muted-foreground">
                {trace.length}
              </span>
              {live && <LiveDot />}
            </div>
            <IconButton
              label="Close modal"
              onClick={() => setTraceModalOpen(false)}
              className="size-7 [&_svg]:size-4"
            >
              <X />
            </IconButton>
          </div>
          <div className="min-h-0 flex-1 overflow-hidden">
            {traceModalOpen && (
              <ConversationTrace
                tree={traceTree ?? []}
                live={live}
                conversation={conversation}
                hasOlder={hasOlder}
                loadingOlder={loadingOlder}
                loadOlder={loadOlder}
                expanded
                selectedTarget={selectedTarget}
                onSelectTarget={setSelectedTarget}
              />
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** One of the panel's two tabs. */
function PanelTab({ selected, onSelect, testId, children }: { selected: boolean; onSelect: () => void; testId: string; children: ReactNode }) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      onClick={onSelect}
      data-testid={testId}
      className={cn(
        "inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
        selected ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
      )}
    >
      {children}
    </button>
  );
}

function IndexGroup({ label, count, job, children }: { label: string; count?: number; job?: boolean; children: ReactNode }) {
  return (
    <section aria-label={label} className="pt-3">
      <h3 className="flex items-center gap-1.5 px-2 pb-1 text-xs text-muted-foreground">
        {job && <Bot aria-hidden className="size-3 shrink-0" />}
        <span className="truncate">{label}</span>
        {count !== undefined && <span className="tabular-nums opacity-70">{count}</span>}
      </h3>
      <ul>{children}</ul>
    </section>
  );
}

/** One line of the index: icon, title, then "word · summary" (either alone when the other is empty). */
function IndexRow({ entry, onOpen }: { entry: Entry; onOpen: () => void }) {
  const { Icon } = entry;
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        data-testid="panel-index-row"
        className="flex w-full cursor-pointer items-start gap-2.5 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            <span className="truncate text-sm">{entry.title}</span>
            {entry.live && <LiveDot />}
          </span>
          <span className="block truncate text-xs text-muted-foreground">
            {[entry.word, entry.summary].filter(Boolean).join(" · ")}
          </span>
        </span>
      </button>
    </li>
  );
}

function SwitcherItem({ entry, onSelect }: { entry: Entry; onSelect: () => void }) {
  const { Icon } = entry;
  return (
    <DropdownMenuItem onSelect={onSelect}>
      <Icon aria-hidden />
      <span className="min-w-0 flex-1 truncate">{entry.title}</span>
      {entry.live && <LiveDot />}
      <span className="shrink-0 text-xs font-normal text-muted-foreground">{entry.word}</span>
    </DropdownMenuItem>
  );
}

function LiveDot() {
  return <span className="size-1.5 shrink-0 rounded-full bg-sky-500 motion-safe:animate-pulse" title="Live" />;
}

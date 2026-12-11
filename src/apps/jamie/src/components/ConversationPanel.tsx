// The conversation's artifacts, beside the thread (Hive's org-chat
// ArtifactPanel): docked on wide screens, a drawer over the thread on narrow
// ones. It opens on an INDEX: the Concepts the conversation read, then what
// each job made under the job's title, and what Jamie made itself. One open,
// ← goes back to the index and its title is a dropdown of the others. A
// Concept opens in its place, and ← goes back to "Concepts read". What its
// card hands to the host (a page, markdown, text, a PDF, an app, a link) a
// click hands there too, as in the thread, rather than opening here.
import { Fragment, useMemo, useState, type ReactNode } from "react";
import { ArrowLeft, BookOpen, Bot, ChevronDown, Maximize2, Minimize2, X, type LucideIcon } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useHost } from "@strut/kit";
import { cn } from "@/lib/utils";
import { conceptKey, conceptsRead, groupDeliverables, type ConversationConcept, type ConversationDeliverable } from "../lib/trace";
import { ArtifactCard, artifactLook, type TurnRuns } from "./ArtifactCard";
import { ConceptHoverCard } from "./ConceptHoverCard";
import { ConceptReader, type SelectedConcept } from "./ConceptReader";
import { IconButton } from "./bits";

/** What the panel shows: its index, "Concepts read", one Concept, or one deliverable by its key. */
export type PanelView = "index" | "concepts" | "concept" | `artifact:${string}`;

export interface ConversationPanelProps {
  view: PanelView;
  onViewChange: (view: PanelView) => void;
  onClose: () => void;
  narrow: boolean;
  conversation: string;
  live: boolean;
  /** Every Concept the conversation touched, by `conceptKey`. */
  concepts: ReadonlyMap<string, ConversationConcept>;
  deliverables: readonly ConversationDeliverable[];
  runs: TurnRuns;
  /** The Concept the "concept" view shows. */
  selectedConcept: SelectedConcept | null;
  onSelectConcept: (next: SelectedConcept) => void;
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
  Icon: LucideIcon;
  live?: boolean;
  /** A click hands it to the host (beside the chat, or a tab) instead. */
  href?: string;
  external?: boolean;
}

const plural = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

export function ConversationPanel({
  view,
  onViewChange,
  onClose,
  narrow,
  conversation,
  live,
  concepts,
  deliverables,
  runs,
  selectedConcept,
  onSelectConcept,
}: ConversationPanelProps) {
  const [wide, setWide] = useState(false);
  const host = useHost();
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

  const split = useMemo(() => conceptsRead(concepts.values()), [concepts]);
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
  const read: Entry = {
    view: "concepts",
    title: "Concepts read",
    word: plural(split.read.length, "Concept"),
    Icon: BookOpen,
    ...(live ? { live: true } : {}),
  };
  const entries = [read, ...made.flatMap((g) => g.entries)];
  const open = entries.find((e) => e.view === view);
  const openDeliverable = view.startsWith("artifact:") ? deliverables.find((d) => `artifact:${deliverableKey(d)}` === view) : undefined;
  const select = (refId: string, name: string, peer?: string) => onSelectConcept({ ref_id: refId, name, ...(peer ? { peer } : {}) });

  const sizeAndClose = (
    <div className="ml-auto flex shrink-0 items-center gap-1">
      {!narrow && (
        <IconButton label={wide ? "Standard width" : "Wider panel"} onClick={() => setWide((w) => !w)} className="size-7 [&_svg]:size-4">
          {wide ? <Minimize2 /> : <Maximize2 />}
        </IconButton>
      )}
      <IconButton label="Close artifacts" onClick={onClose} className="size-7 [&_svg]:size-4">
        <X />
      </IconButton>
    </div>
  );

  let header: ReactNode;
  let body: ReactNode;
  if (view === "concept" && selectedConcept) {
    const concept = concepts.get(conceptKey(selectedConcept));
    header = (
      <div className="flex h-11 shrink-0 items-center gap-1.5 border-b pl-1.5 pr-2">
        <IconButton label="Concepts read" onClick={() => onViewChange("concepts")} className="size-7 [&_svg]:size-4">
          <ArrowLeft />
        </IconButton>
        <h2 className="min-w-0 truncate text-sm font-medium">{concept?.name ?? selectedConcept.name}</h2>
        {sizeAndClose}
      </div>
    );
    body = (
      <div className="h-full overflow-y-auto">
        <ConceptReader key={conceptKey(selectedConcept)} selected={selectedConcept} onSelect={onSelectConcept} concept={concept} />
      </div>
    );
  } else if (open) {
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
    body = openDeliverable ? (
      <div className="h-full overflow-y-auto p-3" data-testid="panel-artifact">
        <ArtifactCard
          key={view}
          artifact={openDeliverable.item.artifact}
          runs={runs}
          conversation={conversation}
          defaultOpen
          bare
          {...(openDeliverable.item.job ? { job: openDeliverable.item.job } : {})}
        />
      </div>
    ) : (
      <ConceptsRead split={split} live={live} onSelect={select} />
    );
  } else {
    header = (
      <div className="flex h-11 shrink-0 items-center gap-2 border-b pl-3 pr-2">
        <h2 className="text-sm font-medium">Artifacts</h2>
        <span className="text-xs tabular-nums text-muted-foreground">{entries.length}</span>
        {sizeAndClose}
      </div>
    );
    body = (
      <div className="h-full overflow-y-auto px-2 pb-4" data-testid="panel-index">
        <IndexGroup label="This conversation">
          <IndexRow entry={read} onOpen={() => onViewChange(read.view)} />
        </IndexGroup>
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
          aria-label="Close artifacts"
          onClick={onClose}
          className="absolute inset-0 z-20 bg-black/40"
          data-testid="panel-scrim"
        />
      )}
      <aside
        aria-label="Artifacts"
        className={cn(
          "flex min-h-0 flex-col border-l bg-background",
          narrow
            ? "absolute inset-y-0 right-0 z-30 w-[92%] max-w-xl shadow-xl"
            : wide
              ? "w-[min(58vw,780px)] shrink-0"
              : "w-[min(44vw,520px)] shrink-0",
        )}
        data-testid="conversation-panel"
        data-view={view}
      >
        {header}
        <div className="min-h-0 flex-1 overflow-hidden">{body}</div>
      </aside>
    </>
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

/** "Concepts read": each Concept the conversation read, in the order first
 *  read, with the turn, under one line of the pages every turn is handed.
 *  A name opens the Concept's page. */
function ConceptsRead({
  split,
  live,
  onSelect,
}: {
  split: ReturnType<typeof conceptsRead>;
  live: boolean;
  onSelect: (refId: string, name: string, peer?: string) => void;
}) {
  const { read, given } = split;
  return (
    <div className="h-full overflow-y-auto p-3" data-testid="panel-concepts">
      {given.length > 0 && <NameLine label="Given every turn" concepts={given} onSelect={onSelect} className="mb-2" />}
      {read.length === 0 ? (
        <p className="py-12 text-center text-xs text-muted-foreground">
          {live ? "Waiting for the first Concept…" : "This conversation hasn't read a Concept yet."}
        </p>
      ) : (
        <ol className="-mx-1">
          {read.map(({ concept: c, turn }) => (
            <li key={conceptKey(c)}>
              <ConceptHoverCard concept={c} onSelect={onSelect} side="left">
                <button
                  type="button"
                  onClick={() => onSelect(c.ref_id, c.name, c.peer)}
                  data-testid="concept-read-row"
                  className="flex w-full cursor-pointer items-baseline gap-2 rounded-md px-1 py-1.5 text-left transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <span className="min-w-0 flex-1 truncate text-sm">{c.name}</span>
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">Turn {turn}</span>
                </button>
              </ConceptHoverCard>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function NameLine({
  label,
  concepts,
  onSelect,
  className,
}: {
  label: string;
  concepts: readonly ConversationConcept[];
  onSelect: (refId: string, name: string, peer?: string) => void;
  className?: string;
}) {
  return (
    <p className={cn("text-xs leading-5 text-muted-foreground", className)}>
      {label}:{" "}
      {concepts.map((c, i) => (
        <Fragment key={conceptKey(c)}>
          {i > 0 && ", "}
          <ConceptHoverCard concept={c} onSelect={onSelect} side="left">
            <button type="button" onClick={() => onSelect(c.ref_id, c.name, c.peer)} className="cursor-pointer transition-colors hover:text-foreground">
              {c.name}
            </button>
          </ConceptHoverCard>
        </Fragment>
      ))}
    </p>
  );
}

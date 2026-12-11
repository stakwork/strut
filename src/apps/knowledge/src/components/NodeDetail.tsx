// The picked node, floating over the graph: its type, where it sits (a
// Concept's path in the tree), name and description, then what it is
// linked to, grouped by how ("Owned by", "Children"), each a chip to step
// to. Opened wide, its docs as markdown (strut/views' DocumentView) and
// where it came from. A Concept's HISTORY: every commit that changed its
// page, and what each did (strut/views' ConceptDiff over `history/read`).
// A Concept's CHECKS — what its readers are held to, each run and judged
// here, and the changes tested against the page (./Checks) — and the changes
// to it waiting on a person, decided here (./Learning); and, for an admin,
// what the dream learned about it, cycle by cycle (./Cycles).
import { useState } from "react";
import { ArrowLeft, BookOpen, History, Maximize2, Minimize2, Pencil, X } from "lucide-react";
import { ConceptDiff, useNode } from "strut/views";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { useLinks } from "../lib/read";
import { textOf } from "../lib/ontology";
import { TREE_TYPE, type ConceptTree } from "../lib/tree";
import type { PendingChange } from "../lib/learning";
import { Chip, Dot, SectionLabel, type Picked } from "./bits";
import { ChangesSection } from "./Learning";
import { ChecksSection } from "./Checks";
import { ConceptCycles } from "./Cycles";
import { Docs, EditText, WithParents } from "./ConceptText";

export interface NodeDetailProps {
  id: string;
  tree?: ConceptTree;
  /** For a Concept: the path the outline shows it on, root first. */
  path?: string[];
  onSelect: (n: Picked) => void;
  onClose: () => void;
  /** Wide: the docs and where it came from too. */
  wide: boolean;
  onWide: (wide: boolean) => void;
  /** Narrow: the card has the page, so it goes Back to the graph and is always wide. */
  narrow?: boolean;
  /** The changes to this node waiting on a person (the dream's proposals). */
  changes?: readonly PendingChange[];
  /** The viewer is an admin of this server: they run a page's checks and test changes to it. */
  admin?: boolean;
}

export function NodeDetail({ id, tree, path, onSelect, onClose, wide, onWide, narrow, changes = [], admin = false }: NodeDetailProps) {
  const q = useNode(id);
  const links = useLinks(id);
  const [history, setHistory] = useState(false);
  /** The text of each Concept up its path, root first, then its own. */
  const [parents, setParents] = useState(false);
  /** An admin writing its text in place. */
  const [editing, setEditing] = useState(false);
  /** What a save said, when it did not simply land (a page from git). */
  const [note, setNote] = useState<string | null>(null);
  if (q.isLoading) return <Skeleton className="m-4 h-32" />;
  if (!q.data) return <p className="p-4 text-sm text-muted-foreground">That node isn't in the graph any more.</p>;
  const n = q.data;
  const t = textOf(n.properties);
  const above = path && path.length > 1 ? path.slice(0, -1).map((p) => tree?.nodes[p]?.name ?? p).join(" › ") : null;
  const repo = typeof n.properties["repo"] === "string" ? (n.properties["repo"] as string) : null;
  const file = typeof n.properties["file"] === "string" ? (n.properties["file"] as string) : null;
  return (
    <article className="flex flex-col" data-testid="node-detail">
      <div className="flex items-center gap-1 border-b px-2 py-1">
        {narrow && (
          <button type="button" onClick={onClose} className="flex items-center gap-1 rounded px-1 py-0.5 text-sm text-muted-foreground hover:text-foreground">
            <ArrowLeft className="size-4" /> Graph
          </button>
        )}
        <span className="flex items-center gap-1.5 px-2 text-xs text-muted-foreground">
          <Dot type={n.node_type} />
          {n.node_type}
        </span>
        <span className="flex-1" />
        {n.node_type === TREE_TYPE && path && path.length > 1 && (
          <button
            type="button"
            onClick={() => {
              setParents(!parents);
              setHistory(false);
              setEditing(false);
              if (!parents) onWide(true);
            }}
            className={cn("flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:text-foreground", parents && "bg-muted text-foreground")}
            aria-pressed={parents}
            title="Read its text under each of its parents', from the root down"
            data-testid="concept-parents-toggle"
          >
            <BookOpen className="size-3.5" />
            With parents
          </button>
        )}
        {n.node_type === TREE_TYPE && admin && (
          <button
            type="button"
            onClick={() => {
              setEditing(!editing);
              setParents(false);
              setHistory(false);
              setNote(null);
              if (!editing) onWide(true);
            }}
            className={cn("flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:text-foreground", editing && "bg-muted text-foreground")}
            aria-pressed={editing}
            data-testid="concept-edit-toggle"
          >
            <Pencil className="size-3.5" />
            Edit
          </button>
        )}
        {n.node_type === TREE_TYPE && n.name && (
          <button
            type="button"
            onClick={() => {
              setParents(false);
              setEditing(false);
              setHistory(!history);
              if (!history) onWide(true);
            }}
            className={cn("flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:text-foreground", history && "bg-muted text-foreground")}
            aria-pressed={history}
            data-testid="concept-history-toggle"
          >
            <History className="size-3.5" />
            History
          </button>
        )}
        {!narrow && (
          <>
            <button type="button" onClick={() => onWide(!wide)} className="flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:text-foreground">
              {wide ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
              {wide ? "Less" : "Docs and more"}
            </button>
            <button type="button" onClick={onClose} aria-label="Close" className="rounded p-1 text-muted-foreground hover:text-foreground">
              <X className="size-4" />
            </button>
          </>
        )}
      </div>
      <div className={cn("flex flex-col gap-4 p-4", wide && "mx-auto w-full max-w-4xl gap-6 px-5")}>
        <header className="space-y-1">
          {above && <p className="truncate text-xs text-muted-foreground">{above}</p>}
          <h1 className={cn("break-words font-semibold tracking-tight", wide ? "text-xl" : "text-base")}>{n.name}</h1>
          {t.description && !history && !parents && !editing && <p className="text-sm leading-relaxed text-muted-foreground">{t.description}</p>}
        </header>

        {history && <ConceptDiff page={{ name: n.name }} />}

        {note && <p className="rounded-md border px-3 py-2 text-xs text-muted-foreground" data-testid="edit-note">{note}</p>}

        {parents && path && <WithParents path={path} tree={tree} onSelect={onSelect} />}

        {editing && (
          <EditText
            id={id}
            description={t.description ?? ""}
            docs={t.docs ?? ""}
            onDone={(said) => {
              setEditing(false);
              setNote(said);
            }}
          />
        )}

        {!history && !parents && !editing && <ChangesSection changes={changes} wide={wide} onWide={onWide} />}

        {!history && !parents && !editing && n.node_type === TREE_TYPE && n.name && <ChecksSection id={id} name={n.name} admin={admin} wide={wide} onWide={onWide} />}

        {!history && !parents && !editing && n.node_type === TREE_TYPE && n.name && <ConceptCycles name={n.name} tree={tree} />}

        {wide && !history && !parents && !editing && (
          <section className="space-y-2">
            <SectionLabel>Docs</SectionLabel>
            <Docs text={t.docs} />
          </section>
        )}

        <section className={cn("space-y-3", (history || parents || editing) && "hidden")}>
          {links.isLoading && <Skeleton className="h-16" />}
          {links.data?.length === 0 && <p className="text-xs text-muted-foreground">Not linked to anything yet.</p>}
          {links.data?.map((g) => (
            <div key={g.key} className="space-y-1.5">
              <SectionLabel>
                {g.label} <span className="tabular-nums">{g.nodes.length}</span>
              </SectionLabel>
              <div className="flex flex-wrap gap-1.5">
                {g.nodes.map((m) => (
                  <Chip key={m.ref_id} node={m} onSelect={onSelect} />
                ))}
              </div>
            </div>
          ))}
        </section>

        {wide && !history && (repo || file) && (
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
            {repo && (
              <>
                <dt className="text-muted-foreground">Repository</dt>
                <dd className="break-all font-mono">{repo}</dd>
              </>
            )}
            {file && (
              <>
                <dt className="text-muted-foreground">File</dt>
                <dd className="break-all font-mono">{file}</dd>
              </>
            )}
          </dl>
        )}
      </div>
    </article>
  );
}

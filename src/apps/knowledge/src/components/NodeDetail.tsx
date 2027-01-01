// The picked node, floating over the graph: its type, where it sits (a
// Concept's path in the tree), name and description, then what it is
// linked to, grouped by how ("Owned by", "Children"), each a chip to step
// to. Opened wide, its docs as markdown (strut/views' DocumentView) and
// where it came from. A Concept's HISTORY: every commit that changed its
// page, and what each did (strut/views' ConceptDiff over `history/read`).
// A Concept's CHECKS — what its readers are held to, each run and judged
// here, and the changes tested against the page (./Checks) — and the changes
// to it waiting on a person, decided here (./Learning); and, for an admin,
// what the dream learned about it, cycle by cycle (./Cycles). An ADMIN edits
// and deletes the node here: a Concept's text through `knowledge/use`
// (./ConceptText), any other node's attributes through `graph/edit-node`.
// A member sees neither button, and the server refuses their writes
// (src/apps/tools.ts `knowledgeAdminPage`).
import { useMemo, useState } from "react";
import { AlertCircle, ArrowLeft, History, Loader2, Maximize2, Minimize2, Pencil, Trash2, X } from "lucide-react";
import { ConceptDiff, ConceptNodeIcon, SeededConceptIcon, displayActor, readableLabel, readableText, useNode } from "strut/views";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { useDeleteNode, useEditNode, useLinks } from "../lib/read";
import { isRichAttribute } from "../lib/content";
import { isSystemType, textOf } from "../lib/ontology";
import { CLAIM_TEMPLATE_TYPE } from "../lib/claim-template";
import { TREE_TYPE, type ConceptTree } from "../lib/tree";
import {
  attrLabel,
  buildEditPayload,
  conceptMeta,
  displayAttributes,
  editableFields,
  formatConceptTime,
  initialDraft,
  type TypeSchema,
} from "../lib/attributes";
import type { PendingChange } from "../lib/learning";
import { AttributeValue } from "./ArtifactContent";
import { Chip, Dot, SectionLabel, type Picked } from "./bits";
import { ChangesSection } from "./Learning";
import { ChecksSection } from "./Checks";
import { ConceptCycles } from "./Cycles";
import { AttributeInputs } from "./NodeForm";
import { Docs, EditText, WithParents } from "./ConceptText";
import { ClaimTemplatePanel } from "./ClaimTemplatePanel";

export interface NodeDetailProps {
  id: string;
  tree?: ConceptTree;
  /** Schema map from the ontology, so edit and attribute display know every type's fields. */
  schemas?: readonly TypeSchema[];
  /** For a Concept: the path the outline shows it on, root first. */
  path?: string[];
  onSelect: (n: Picked) => void;
  onClose: () => void;
  /** Called after an edit changes the node's name, so the selection and trail stay current. */
  onUpdated?: (n: Picked) => void;
  /** Called after the node is deleted. */
  onDeleted?: (refId: string) => void;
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

export function NodeDetail({ id, tree, schemas = [], path, onSelect, onClose, onUpdated, onDeleted, wide, onWide, narrow, changes = [], admin = false }: NodeDetailProps) {
  const q = useNode(id);
  const links = useLinks(id);
  const editNode = useEditNode();
  const deleteNode = useDeleteNode();
  const [history, setHistory] = useState(false);
  /** The text of each Concept up its path, root first, then its own. */
  const [parents, setParents] = useState(false);
  /** An admin writing it in place: a Concept's text, any other node's attributes. */
  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  /** What a save said, when it did not simply land (a page from git). */
  const [note, setNote] = useState<string | null>(null);
  const n = q.data;
  const schema = useMemo(() => (n ? schemas.find((s) => s.type === n.node_type) : undefined), [schemas, n]);
  /** An admin writes it, unless it is a system type or another package keeps its type to itself. */
  const writes = admin && !!n && !schema?.keptBy && !isSystemType(n.node_type);
  const fields = useMemo(() => (n ? editableFields(schema, n.properties, "edit") : []), [schema, n]);
  const attrs = useMemo(() => (n ? displayAttributes(n.properties, schema) : []), [n, schema]);

  if (q.isLoading) return <Skeleton className="m-4 h-32" />;
  if (!n) return <p className="p-4 text-sm text-muted-foreground">That node isn't in the graph any more.</p>;
  const t = textOf(n.properties);
  const displayName = readableLabel(n.name) || n.ref_id.slice(0, 8);
  const displayDesc = t.description ? readableText(t.description) : null;
  const above = path && path.length > 1 ? path.slice(0, -1).map((p) => readableLabel(tree?.nodes[p]?.name ?? p)).join(" › ") : null;
  /** A Concept's text is written through `knowledge/use` (./ConceptText `EditText`); any other node's attributes here. */
  const concept = n.node_type === TREE_TYPE;
  const meta = concept ? conceptMeta(n) : {};
  const hasMeta = Boolean(meta.createdBy || meta.createdAt || meta.updatedAt);

  const startEdit = () => {
    if (!concept) setDraft(initialDraft(fields, n.properties));
    setError(null);
    setNote(null);
    setHistory(false);
    setParents(false);
    setConfirmDelete(false);
    setEditing(true);
    onWide(true);
  };

  const saveEdit = async () => {
    setError(null);
    setNote(null);
    const built = buildEditPayload(n.node_type, fields, n.properties, draft);
    if ("error" in built) {
      setError(built.error);
      return;
    }
    if (!built.changed) {
      setEditing(false);
      return;
    }
    try {
      const res = await editNode.mutateAsync({ ref_id: id, ...built.payload });
      if (res.note && res.status !== "Success") {
        setNote(res.note);
        setEditing(false);
        return;
      }
      const nextName =
        typeof built.payload.node_data?.["name"] === "string" && built.payload.node_data["name"].trim()
          ? built.payload.node_data["name"].trim()
          : n.name;
      onUpdated?.({ ref_id: id, node_type: n.node_type, name: nextName });
      setEditing(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const runDelete = async () => {
    setError(null);
    try {
      await deleteNode.mutateAsync({ ref_id: id });
      setConfirmDelete(false);
      onDeleted?.(id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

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
          {n.node_type === TREE_TYPE && (
            <SeededConceptIcon seeded={n.seeded ?? tree?.nodes[id]?.seeded} repository={n.seededRepo ?? tree?.nodes[id]?.seededRepo} size={12} />
          )}
        </span>
        <span className="flex-1" />
        {n.node_type === TREE_TYPE && path && path.length > 1 && (
          <button
            type="button"
            onClick={() => {
              setParents(!parents);
              setHistory(false);
              setEditing(false);
              setConfirmDelete(false);
              if (!parents) onWide(true);
            }}
            className={cn("flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:text-foreground", parents && "bg-muted text-foreground")}
            aria-pressed={parents}
            title="Read its text under each of its parents', from the root down"
            data-testid="concept-parents-toggle"
          >
            <ConceptNodeIcon className="size-3.5" />
            With parents
          </button>
        )}
        {admin && schema?.keptBy && (
          <span className="whitespace-nowrap px-1.5 text-xs text-muted-foreground" title={`Kept by ${schema.keptBy}`} data-testid="read-only-node">
            Read-only
          </span>
        )}
        {writes && (
          <button
            type="button"
            onClick={() => (editing ? setEditing(false) : startEdit())}
            className={cn("flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-1 text-xs text-muted-foreground hover:text-foreground", editing && "bg-muted text-foreground")}
            aria-pressed={editing}
            aria-label="Edit"
            title="Edit"
            data-testid="edit-node"
          >
            <Pencil className="size-3.5" />
            {wide && "Edit"}
          </button>
        )}
        {writes && (
          <button
            type="button"
            onClick={() => {
              setConfirmDelete(!confirmDelete);
              setEditing(false);
              setError(null);
            }}
            className={cn("flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-1 text-xs text-muted-foreground hover:text-destructive", confirmDelete && "bg-destructive/10 text-destructive")}
            aria-label="Delete"
            title="Delete"
            data-testid="delete-node"
          >
            <Trash2 className="size-3.5" />
            {wide && "Delete"}
          </button>
        )}
        {n.node_type === TREE_TYPE && n.name && (
          <button
            type="button"
            onClick={() => {
              const next = !history;
              setHistory(next);
              if (next) {
                setParents(false);
                setEditing(false);
                setConfirmDelete(false);
                onWide(true);
              }
            }}
            className={cn("flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-1 text-xs text-muted-foreground hover:text-foreground", history && "bg-muted text-foreground")}
            aria-pressed={history}
            aria-label="History"
            title="History"
            data-testid="concept-history-toggle"
          >
            <History className="size-3.5" />
            {wide && "History"}
          </button>
        )}
        {!narrow && (
          <>
            <button
              type="button"
              onClick={() => onWide(!wide)}
              aria-label={wide ? "Less" : "Docs and more"}
              title={wide ? "Less" : "Docs and more"}
              className="flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-1 text-xs text-muted-foreground hover:text-foreground"
            >
              {wide ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
              {wide ? "Less" : "More"}
            </button>
            <button type="button" onClick={onClose} aria-label="Close" title="Close" className="rounded p-1 text-muted-foreground hover:text-foreground">
              <X className="size-4" />
            </button>
          </>
        )}
      </div>
      <div className={cn("flex flex-col gap-4 p-4", wide && "artifact-surface mx-auto w-full max-w-[860px] gap-6 px-6 py-5")}>
        {confirmDelete && (
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs" data-testid="delete-confirm-bar">
            <span className="flex-1 text-foreground">
              Delete <strong>{displayName}</strong> ({n.node_type})? Its links will be removed.
            </span>
            <button
              type="button"
              onClick={() => setConfirmDelete(false)}
              disabled={deleteNode.isPending}
              className="rounded border bg-background px-2.5 py-1 font-medium text-muted-foreground hover:text-foreground disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void runDelete()}
              disabled={deleteNode.isPending}
              className="inline-flex items-center gap-1 rounded bg-destructive px-2.5 py-1 font-medium text-destructive-foreground hover:bg-destructive/90 disabled:opacity-50"
              data-testid="confirm-delete"
            >
              {deleteNode.isPending && <Loader2 className="size-3 animate-spin" />}
              Delete
            </button>
          </div>
        )}

        {note && (
          <p className="flex items-start gap-1.5 rounded-md border bg-muted/50 px-3 py-2 text-xs text-muted-foreground" data-testid="edit-note">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
            <span>{note}</span>
          </p>
        )}

        {error && !editing && (
          <p className="flex items-start gap-1.5 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive" data-testid="node-error">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
            <span>{error}</span>
          </p>
        )}

        {editing && !concept ? (
          <div className="space-y-4" data-testid="edit-node-form">
            <header className="space-y-1">
              {above && <p className="truncate text-xs text-muted-foreground">{above}</p>}
              <h2 className="text-base font-semibold">Edit {n.node_type}</h2>
            </header>
            <AttributeInputs
              fields={fields}
              draft={draft}
              disabled={editNode.isPending}
              onChange={(name, value) => setDraft((prev) => ({ ...prev, [name]: value }))}
            />
            {error && (
              <p className="flex items-start gap-1.5 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive" data-testid="edit-node-error">
                <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                <span>{error}</span>
              </p>
            )}
            <div className="flex items-center justify-end gap-2 border-t pt-3">
              <button
                type="button"
                onClick={() => {
                  setEditing(false);
                  setError(null);
                }}
                disabled={editNode.isPending}
                className="rounded-md border px-3 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void saveEdit()}
                disabled={editNode.isPending}
                className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                data-testid="save-node"
              >
                {editNode.isPending && <Loader2 className="size-3.5 animate-spin" />}
                Save
              </button>
            </div>
          </div>
        ) : (
          <>
            {(!editing || above) && (
              <header className="space-y-1.5">
                {above && <p className="truncate text-xs text-[var(--ads-soft)]">{above}</p>}
                {!editing && (
                  <h1
                    className={cn(
                      "flex items-center gap-2 break-words font-semibold text-[var(--ads-ink)]",
                      wide ? "text-[28px] leading-[1.2] tracking-[-0.02em]" : "text-base tracking-tight",
                    )}
                  >
                    <span className="min-w-0">{displayName}</span>
                    {n.node_type === TREE_TYPE && (
                      <SeededConceptIcon
                        seeded={n.seeded ?? tree?.nodes[id]?.seeded}
                        repository={n.seededRepo ?? tree?.nodes[id]?.seededRepo}
                        size={wide ? 18 : 14}
                      />
                    )}
                  </h1>
                )}
                {displayDesc && !history && !parents && !editing && (
                  <p className={cn("leading-relaxed text-[var(--ads-grey)]", wide ? "text-[15px]" : "text-sm")}>{displayDesc}</p>
                )}
                {concept && !history && !parents && !editing && hasMeta && (
                  <div className={cn("flex pt-1 text-xs text-muted-foreground", wide ? "flex-wrap items-center gap-x-2 gap-y-0.5" : "flex-col gap-0.5")} data-testid="concept-meta">
                    {(meta.createdBy || meta.createdAt) && (
                      <span data-testid="concept-added">
                        Added
                        {meta.createdBy && (
                          <>
                            {" by "}
                            <span className="text-foreground/80" title={meta.createdBy}>
                              {displayActor(meta.createdBy)}
                            </span>
                          </>
                        )}
                        {meta.createdBy && meta.createdAt && <span aria-hidden="true"> · </span>}
                        {meta.createdAt && (
                          <>
                            {!meta.createdBy && " "}
                            <time dateTime={new Date(meta.createdAt).toISOString()} title={new Date(meta.createdAt).toLocaleString()}>
                              {formatConceptTime(meta.createdAt)}
                            </time>
                          </>
                        )}
                      </span>
                    )}
                    {wide && (meta.createdBy || meta.createdAt) && meta.updatedAt && <span aria-hidden="true">·</span>}
                    {meta.updatedAt && (
                      <span data-testid="concept-edited">
                        Edited{" "}
                        <time dateTime={new Date(meta.updatedAt).toISOString()} title={new Date(meta.updatedAt).toLocaleString()}>
                          {formatConceptTime(meta.updatedAt)}
                        </time>
                      </span>
                    )}
                  </div>
                )}
              </header>
            )}

            {history && <ConceptDiff page={{ name: n.name }} />}

            {parents && path && <WithParents path={path} tree={tree} onSelect={onSelect} />}

            {editing && (
              <EditText
                id={id}
                name={typeof n.properties["name"] === "string" ? n.properties["name"] : n.name}
                description={t.description ?? ""}
                docs={t.docs ?? ""}
                onDone={(said, nextName) => {
                  if (nextName) onUpdated?.({ ref_id: id, node_type: n.node_type, name: nextName });
                  setEditing(false);
                  setNote(said);
                }}
              />
            )}

            {!history && !parents && !editing && <ChangesSection changes={changes} wide={wide} onWide={onWide} />}

            {!history && !parents && !editing && concept && n.name && <ChecksSection id={id} name={n.name} admin={admin} wide={wide} onWide={onWide} />}

            {!history && !parents && !editing && concept && n.name && <ConceptCycles name={n.name} tree={tree} wide={wide} />}

            {!history && !parents && !editing && n.node_type === CLAIM_TEMPLATE_TYPE && (
              <ClaimTemplatePanel id={id} properties={n.properties} onSelect={onSelect} wide={wide} />
            )}

            {wide && !history && !parents && !editing && (t.docs || concept) && (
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

            {wide && !history && !parents && !editing && attrs.length > 0 && (
              <section className="space-y-3" data-testid="node-attributes">
                <SectionLabel>Attributes</SectionLabel>
                <dl className="space-y-3">
                  {attrs.map((a) => {
                    const raw = n.properties?.[a.name];
                    const rich = isRichAttribute(raw);
                    return rich ? (
                      <div key={a.name} className="space-y-1.5" data-testid={`attr-${a.name}`}>
                        <dt className="text-[12.5px] font-medium text-[var(--ads-grey)]">{attrLabel(a.name)}</dt>
                        <dd className="min-w-0">
                          <AttributeValue raw={raw} fallback={a.value} />
                        </dd>
                      </div>
                    ) : (
                      <div key={a.name} className="grid grid-cols-[minmax(120px,auto)_1fr] items-baseline gap-x-4 gap-y-1" data-testid={`attr-${a.name}`}>
                        <dt className="text-[12.5px] font-medium text-[var(--ads-grey)]">{attrLabel(a.name)}</dt>
                        <dd className="min-w-0">
                          <AttributeValue raw={raw} fallback={a.value} />
                        </dd>
                      </div>
                    );
                  })}
                </dl>
              </section>
            )}
          </>
        )}
      </div>
    </article>
  );
}

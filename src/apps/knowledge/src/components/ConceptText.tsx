// A Concept's TEXT, on its card: read with its parents — the whole text of
// each Concept up its PARENT_OF path, root first, then its own, so a reader
// checks it fits with what its parents say — and, for an admin, written in
// place (`knowledge/use { ref_id, name, docs, description }`: graph/edit-node's
// change; a page whose text comes from git is a proposal into its file, which
// the admin's Save accepts, as Use does for a tested wording).
import { useState } from "react";
import { Loader2 } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useStrutClient } from "@strut/kit";
import { SeededConceptIcon, detectBodyKind, readableLabel, readableText, useNode } from "strut/views";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { parseJsonValue } from "../lib/content";
import { textOf } from "../lib/ontology";
import { TREE_TYPE, type ConceptTree } from "../lib/tree";
import { ArtifactJson, ArtifactMarkdown } from "./ArtifactContent";
import { SectionLabel, type Picked } from "./bits";

/** Docs as the card draws them: the card scrolls, so they are not a box of their own. */
export function Docs({ text }: { text: string | null | undefined }) {
  if (!text) return <p className="text-sm text-muted-foreground">Nothing written on this yet.</p>;
  const kind = detectBodyKind(text);
  if (kind === "json") {
    const parsed = parseJsonValue(text);
    if (parsed.ok) {
      return <ArtifactJson data={parsed.data} data-testid="docs-json" />;
    }
    const formatted = readableText(text, { multiline: true });
    return formatted ? (
      <div className="artifact-surface whitespace-pre-wrap break-words text-[15px] leading-relaxed text-[var(--ads-ink)]" data-testid="docs-json">
        {formatted}
      </div>
    ) : (
      <p className="text-sm text-muted-foreground">Nothing written on this yet.</p>
    );
  }
  return <ArtifactMarkdown text={text} kind={kind} />;
}

/** Each Concept on `path` (root first, the card's own last), with its whole text. */
export function WithParents({ path, tree, onSelect }: { path: string[]; tree?: ConceptTree; onSelect: (n: Picked) => void }) {
  return (
    <div className="space-y-6" data-testid="with-parents">
      {path.map((id, i) => (
        <PathPage key={id} id={id} depth={i} own={i === path.length - 1} name={tree?.nodes[id]?.name} seeded={tree?.nodes[id]?.seeded} seededRepo={tree?.nodes[id]?.seededRepo} onSelect={onSelect} />
      ))}
    </div>
  );
}

function PathPage({ id, depth, own, name, seeded: treeSeeded, seededRepo: treeSeededRepo, onSelect }: { id: string; depth: number; own: boolean; name?: string; seeded?: boolean; seededRepo?: string | null; onSelect: (n: Picked) => void }) {
  const q = useNode(id);
  const t = q.data ? textOf(q.data.properties) : null;
  const rawTitle = q.data?.name ?? name ?? id.slice(0, 8);
  const title = readableLabel(rawTitle) || id.slice(0, 8);
  const desc = t?.description ? readableText(t.description) : null;
  const isSeeded = q.data?.seeded ?? treeSeeded;
  const seededRepo = q.data?.seededRepo ?? treeSeededRepo;
  return (
    <section className={cn("artifact-surface space-y-2.5 border-l-2 pl-4", own ? "border-[var(--ads-accent)]" : "border-[var(--ads-line)]")} data-testid="parent-page">
      <SectionLabel>{own ? "This concept" : depth === 0 ? "Root" : `Parent, ${depth} below the root`}</SectionLabel>
      {own ? (
        <h2 className="flex items-center gap-2 text-[20px] font-semibold leading-snug tracking-[-0.02em] text-[var(--ads-ink)]">
          <span className="min-w-0">{title}</span>
          <SeededConceptIcon seeded={isSeeded} repository={seededRepo} size={15} />
        </h2>
      ) : (
        <button type="button" onClick={() => onSelect({ ref_id: id, node_type: TREE_TYPE, name: rawTitle })} className="inline-flex items-center gap-2 text-left text-[20px] font-semibold leading-snug tracking-[-0.02em] text-[var(--ads-ink)] hover:text-[var(--ads-accent)]">
          <span className="min-w-0">{title}</span>
          <SeededConceptIcon seeded={isSeeded} repository={seededRepo} size={15} />
        </button>
      )}
      {q.isLoading && <Skeleton className="h-16" />}
      {desc && <p className="text-[15px] leading-relaxed text-[var(--ads-grey)]">{desc}</p>}
      {q.data && <Docs text={t?.docs} />}
    </section>
  );
}

/** The page's name, one line and docs as boxes to write in; Save puts them on the page. */
export function EditText({
  id,
  name,
  description,
  docs,
  onDone,
}: {
  id: string;
  name: string;
  description: string;
  docs: string;
  onDone: (note: string | null, nextName?: string) => void;
}) {
  const client = useStrutClient();
  const qc = useQueryClient();
  const [title, setTitle] = useState(name);
  const [line, setLine] = useState(description);
  const [text, setText] = useState(docs);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmedName = title.trim();
  const nameChanged = trimmedName !== name.trim();
  const changed = nameChanged || line !== description || text !== docs;
  const save = async () => {
    if (!trimmedName) {
      setError("Name cannot be empty.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const r = (await client.run("knowledge/use", {
        ref_id: id,
        ...(nameChanged ? { name: trimmedName } : {}),
        docs: text,
        description: line,
      })) as { status?: string; proposal?: string; checkout?: string; note?: string };
      let note: string | null = null;
      let renamed: string | undefined;
      if (r.status === "pending" && r.proposal) {
        // A page whose text comes from git: written to its file on an admin's yes, given by this Save.
        const out = (await client.run("proposal/decide", { id: r.proposal, action: "accept" })) as { status: string; result?: { error?: string } };
        note = out.status === "applied" ? `Written to the concept's file in ${r.checkout === "strut" ? "strut's checkout" : r.checkout}.` : `It could not be written: ${out.result?.error ?? "the step failed"}`;
      } else if (r.status === "skipped") {
        note = r.note ?? "Nothing changed.";
      } else if (nameChanged && r.status === "Success") {
        renamed = trimmedName;
      }
      await qc.invalidateQueries();
      onDone(note, renamed);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };
  return (
    <section className="space-y-2" data-testid="edit-text">
      <SectionLabel>Name</SectionLabel>
      <Input value={title} onChange={(e) => setTitle(e.target.value)} aria-label="Name" data-testid="edit-name" />
      <SectionLabel>Description</SectionLabel>
      <Input value={line} onChange={(e) => setLine(e.target.value)} aria-label="Description" data-testid="edit-description" />
      <SectionLabel>Docs</SectionLabel>
      <Textarea value={text} onChange={(e) => setText(e.target.value)} aria-label="Docs" data-testid="edit-docs" className="min-h-[50vh] font-mono text-xs leading-relaxed" />
      {error && <p className="text-xs text-destructive" data-testid="edit-error">{error}</p>}
      <div className="flex items-center gap-2">
        <Button size="sm" onClick={() => void save()} disabled={!changed || !trimmedName || saving} data-testid="edit-save">
          {saving && <Loader2 className="size-3.5 animate-spin" />}
          Save
        </Button>
        <Button size="sm" variant="ghost" onClick={() => onDone(null)} disabled={saving}>
          Cancel
        </Button>
      </div>
    </section>
  );
}

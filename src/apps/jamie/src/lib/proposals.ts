// Who may accept a proposal, as the card draws it. A proposal only an admin
// accepts (`approver: "admin"`: installing a package) shows its viewer an
// Accept only when they are an admin of this strut server — `proposal/get`
// says (`viewer.admin`, from the app door); anyone else reads that an admin
// must approve it, and may still reject it. Until the live read says who the
// viewer is, neither shows: an Accept that would be refused, or a line an
// admin would not need.
//
// Also holds the pure helpers for Concept proposal cards: naming (`stepLabel`,
// following the Naming Concepts convention), extracting the target Concept /
// parent from a proposal's input + result, building the focused Concept tree
// preview rows, and summarizing a Concept's edges.
import type { ConceptTree } from "strut/views";

export type AcceptLook = "accept" | "admin" | "unknown";

export function acceptLook(approver: "admin" | undefined, viewer: { admin: boolean } | undefined): AcceptLook {
  if (approver !== "admin") return "accept";
  if (!viewer) return "unknown";
  return viewer.admin ? "accept" : "admin";
}

/** The line a viewer who is not an admin reads in place of Accept. */
export const ADMIN_MUST_APPROVE = "An admin must approve this.";

/** The line a viewer reads on someone else's card in a shared conversation
 *  (`viewer.decides` false), in place of buttons the decision would refuse:
 *  accepting runs it as the person who asked, so it is theirs. An actor key
 *  (`evanfeenstra-cd06…`) reads as its name part. */
export function waitingFor(actor: string | undefined): string {
  const name = actor?.replace(/-[0-9a-f]{12,}$/, "");
  return name ? `Waiting for ${name} to decide: it was their ask.` : "Waiting for the person who asked to decide.";
}

/** Overrides for step types whose internal name says "page" for a Concept. */
const STEP_LABELS: Record<string, string> = {
  "knowledge/add-page": "Knowledge · add concept",
  "knowledge/edit-page": "Knowledge · edit concept",
  "knowledge/write-pages": "Knowledge · write concepts",
};

/** `graph/create-node` → "Graph · create node"; `knowledge/add-page` → "Knowledge · add concept". */
export function stepLabel(step: string): string {
  if (STEP_LABELS[step]) return STEP_LABELS[step]!;
  const [ns, name] = step.includes("/") ? [step.slice(0, step.indexOf("/")), step.slice(step.indexOf("/") + 1)] : ["", step];
  const words = name.replace(/[-_]/g, " ");
  return ns ? `${ns[0]!.toUpperCase()}${ns.slice(1)} · ${words}` : words;
}

const MIN_DOCS = 20;
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const rec = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

export interface ConceptProposalTarget {
  kind: "add" | "edit";
  /** Existing Concept ref_id: for edit, input.ref_id; for add, result.output.target_ref_id (once applied) or input.target_ref_id. */
  refId?: string;
  /** Parent Concept ref_id for add (`input.source_ref_id`). */
  parentRefId?: string;
  /** Parent Concept name fallback if `source_data.name` was given inline. */
  parentName?: string;
  /** Concept name (edited name if edited, else input.target_data.name or input.node_data.name). */
  name?: string;
  /** Whether the proposed Concept has enough docs to show a filled amber dot. */
  hasDocs?: boolean;
  /** Edge type linking parent → child (e.g. "PARENT_OF"). */
  edgeType?: string;
}

/** Extract the Concept tree placement from a Concept proposal, or null for non-Concept proposals. */
export function conceptProposalTarget(
  step: string,
  input: unknown,
  opts?: { resultOutput?: unknown; edits?: Record<string, string> },
): ConceptProposalTarget | null {
  const inp = rec(input);
  if (!inp) return null;
  const out = rec(opts?.resultOutput);

  if (step === "knowledge/edit-page") {
    const refId = str(inp["ref_id"]);
    if (!refId) return null;
    const nodeData = rec(inp["node_data"]);
    const name = str(opts?.edits?.["name"]) ?? str(nodeData?.["name"]);
    return { kind: "edit", refId, ...(name ? { name } : {}) };
  }

  if (step === "knowledge/add-page" || step === "graph/create-triplet") {
    const edge = str(inp["edge_type"])?.toUpperCase().replace(/ /g, "_");
    const targetType = str(inp["target_type"])?.toLowerCase();
    if (step === "graph/create-triplet" && (edge !== "PARENT_OF" || targetType !== "concept")) return null;
    if (edge && edge !== "PARENT_OF") return null;
    const targetData = rec(inp["target_data"]);
    const sourceData = rec(inp["source_data"]);
    const refId = str(out?.["target_ref_id"]) ?? str(inp["target_ref_id"]);
    const parentRefId = str(inp["source_ref_id"]);
    const parentName = str(sourceData?.["name"]);
    const name = str(opts?.edits?.["name"]) ?? str(targetData?.["name"]);
    const docs = opts?.edits?.["docs"] ?? targetData?.["docs"];
    const hasDocs = typeof docs === "string" && docs.trim().length >= MIN_DOCS;
    if (!refId && !parentRefId && !parentName && !name) return null;
    return {
      kind: "add",
      ...(refId ? { refId } : {}),
      ...(parentRefId ? { parentRefId } : {}),
      ...(parentName ? { parentName } : {}),
      ...(name ? { name } : {}),
      hasDocs,
      edgeType: edge ?? "PARENT_OF",
    };
  }

  return null;
}

/** Virtual id for a proposed Concept that does not exist in the graph yet. */
export const PROPOSED_CONCEPT_ID = "__proposed__";

/** Default cap on direct children shown under the target Concept before "+ N more". */
export const MAX_PREVIEW_CHILDREN = 5;

export interface PreviewRow {
  id: string;
  name: string;
  depth: number;
  hasDocs: boolean;
  childCount: number;
  /** On the ancestor path to the target Concept (matches Knowledge Tree's lit state). */
  lit: boolean;
  /** The target Concept (either being edited or proposed to be added). */
  target: boolean;
  /** Not yet in the graph (pending add). */
  proposed: boolean;
  /** Clicking opens this Concept in Knowledge in a new tab. */
  openable: boolean;
  /** Edge type label shown on a proposed link (e.g. "PARENT_OF"). */
  edgeLabel?: string;
  /** Expanded in this preview. */
  expanded: boolean;
  /** Number of hidden sibling rows under this parent row (when collapsed to the focused path). */
  hiddenSiblings?: number;
  /** Number of hidden child rows under the target row (when capped). */
  hiddenChildren?: number;
}

export interface ProposalTreePreview {
  rows: PreviewRow[];
  /** All parent Concepts of the target (including additional parents when multi-parent). */
  parents: Array<{ id: string; name: string }>;
  /** Direct children of the target Concept. */
  children: Array<{ id: string; name: string }>;
  /** Which ref_id "Open in Knowledge" opens (target if in graph, else parent). */
  knowledgeRefId?: string;
  /** Target Concept already exists in the live tree. */
  inTree: boolean;
}

/** Cycle-safe path from a root down to `id`, root first. */
function pathFromRoot(tree: ConceptTree, id: string, seen = new Set<string>()): string[] | null {
  if (!tree.nodes[id] || seen.has(id)) return null;
  const ps = tree.parents[id] ?? [];
  if (!ps.length) return [id];
  seen.add(id);
  for (const p of ps) {
    const path = pathFromRoot(tree, p, seen);
    if (path) return [...path, id];
  }
  return [id];
}

const conceptHasDocs = (docs: string | null | undefined) => (docs?.trim().length ?? 0) >= MIN_DOCS;

/** Build the focused Concept tree rows for a Concept proposal card. */
export function buildProposalTreePreview(
  tree: ConceptTree,
  target: ConceptProposalTarget,
  opts?: { showAllSiblings?: boolean; showAllChildren?: boolean },
): ProposalTreePreview {
  const showAllSiblings = !!opts?.showAllSiblings;
  const showAllChildren = !!opts?.showAllChildren;
  const rows: PreviewRow[] = [];

  const pushChildrenOf = (id: string, depth: number): { shown: number; hidden: number } => {
    const kids = tree.children[id] ?? [];
    const limit = showAllChildren ? kids.length : Math.min(kids.length, MAX_PREVIEW_CHILDREN);
    for (let i = 0; i < limit; i++) {
      const kid = tree.nodes[kids[i]!]!;
      rows.push({
        id: kid.id,
        name: kid.name,
        depth,
        hasDocs: conceptHasDocs(kid.docs),
        childCount: (tree.children[kid.id] ?? []).length,
        lit: false,
        target: false,
        proposed: false,
        openable: true,
        expanded: false,
      });
    }
    return { shown: limit, hidden: kids.length - limit };
  };

  // Case 1: target Concept already exists in the graph (edit, applied add, or linking existing).
  if (target.refId && tree.nodes[target.refId]) {
    const live = tree.nodes[target.refId]!;
    const path = pathFromRoot(tree, live.id) ?? [live.id];
    const parents = (tree.parents[live.id] ?? []).map((id) => ({ id, name: tree.nodes[id]!.name }));
    const children = (tree.children[live.id] ?? []).map((id) => ({ id, name: tree.nodes[id]!.name }));
    const immediateParentId = path.length >= 2 ? path[path.length - 2] : undefined;

    for (let i = 0; i < path.length - 1; i++) {
      const ancId = path[i]!;
      const anc = tree.nodes[ancId]!;
      const kids = tree.children[ancId] ?? [];
      const isImmediateParent = ancId === immediateParentId;
      const hiddenSiblings = isImmediateParent && !showAllSiblings && kids.length > 1 ? kids.length - 1 : 0;
      rows.push({
        id: anc.id,
        name: anc.name,
        depth: i,
        hasDocs: conceptHasDocs(anc.docs),
        childCount: kids.length,
        lit: true,
        target: false,
        proposed: false,
        openable: true,
        expanded: true,
        ...(hiddenSiblings > 0 ? { hiddenSiblings } : {}),
      });
    }

    const targetDepth = path.length - 1;
    const pushTarget = () => {
      const idx = rows.length;
      rows.push({
        id: live.id,
        name: target.name || live.name,
        depth: targetDepth,
        hasDocs: conceptHasDocs(live.docs),
        childCount: children.length,
        lit: true,
        target: true,
        proposed: false,
        openable: true,
        expanded: children.length > 0,
      });
      const { hidden } = pushChildrenOf(live.id, targetDepth + 1);
      if (hidden > 0) rows[idx]!.hiddenChildren = hidden;
    };

    if (immediateParentId && showAllSiblings) {
      for (const sibId of tree.children[immediateParentId] ?? []) {
        if (sibId === live.id) {
          pushTarget();
        } else {
          const sib = tree.nodes[sibId]!;
          rows.push({
            id: sib.id,
            name: sib.name,
            depth: targetDepth,
            hasDocs: conceptHasDocs(sib.docs),
            childCount: (tree.children[sib.id] ?? []).length,
            lit: false,
            target: false,
            proposed: false,
            openable: true,
            expanded: false,
          });
        }
      }
    } else {
      pushTarget();
    }

    return { rows, parents, children, knowledgeRefId: live.id, inTree: true };
  }

  // Case 2: pending add — Concept does not exist in the graph yet.
  const parentId =
    target.parentRefId && tree.nodes[target.parentRefId]
      ? target.parentRefId
      : target.parentName
        ? Object.values(tree.nodes).find((n) => n.name === target.parentName)?.id
        : undefined;

  const proposedName = target.name || "New Concept";

  if (parentId) {
    const path = pathFromRoot(tree, parentId) ?? [parentId];
    const parentNode = tree.nodes[parentId]!;
    const existingSibs = tree.children[parentId] ?? [];

    for (let i = 0; i < path.length; i++) {
      const ancId = path[i]!;
      const anc = tree.nodes[ancId]!;
      const isParent = ancId === parentId;
      const kids = tree.children[ancId] ?? [];
      rows.push({
        id: anc.id,
        name: anc.name,
        depth: i,
        hasDocs: conceptHasDocs(anc.docs),
        childCount: kids.length + (isParent ? 1 : 0),
        lit: true,
        target: false,
        proposed: false,
        openable: true,
        expanded: true,
        ...(isParent && !showAllSiblings && existingSibs.length > 0 ? { hiddenSiblings: existingSibs.length } : {}),
      });
    }

    const proposedRow: PreviewRow = {
      id: PROPOSED_CONCEPT_ID,
      name: proposedName,
      depth: path.length,
      hasDocs: !!target.hasDocs,
      childCount: 0,
      lit: true,
      target: true,
      proposed: true,
      openable: false,
      edgeLabel: target.edgeType ?? "PARENT_OF",
      expanded: false,
    };

    if (showAllSiblings && existingSibs.length > 0) {
      let inserted = false;
      for (const sibId of existingSibs) {
        const sib = tree.nodes[sibId]!;
        if (!inserted && proposedName.localeCompare(sib.name) <= 0) {
          rows.push(proposedRow);
          inserted = true;
        }
        rows.push({
          id: sib.id,
          name: sib.name,
          depth: path.length,
          hasDocs: conceptHasDocs(sib.docs),
          childCount: (tree.children[sib.id] ?? []).length,
          lit: false,
          target: false,
          proposed: false,
          openable: true,
          expanded: false,
        });
      }
      if (!inserted) rows.push(proposedRow);
    } else {
      rows.push(proposedRow);
    }

    return {
      rows,
      parents: [{ id: parentNode.id, name: parentNode.name }],
      children: [],
      knowledgeRefId: parentNode.id,
      inTree: false,
    };
  }

  // Fallback: parent not found in the tree (e.g., new root or parent created inline).
  rows.push({
    id: PROPOSED_CONCEPT_ID,
    name: proposedName,
    depth: 0,
    hasDocs: !!target.hasDocs,
    childCount: 0,
    lit: true,
    target: true,
    proposed: true,
    openable: false,
    ...(target.edgeType ? { edgeLabel: target.edgeType } : {}),
    expanded: false,
  });
  return { rows, parents: [], children: [], inTree: false };
}

export interface EdgeCountItem {
  type: string;
  direction: "in" | "out";
  count: number;
}

/** Parse `node.edges` (e.g. `{ PARENT_OF: 2, "<-PARENT_OF": 1, "<-ACCESSED": 5 }`) into non-PARENT_OF edge items, largest count first. */
export function otherEdges(edges: Record<string, number> | undefined): EdgeCountItem[] {
  if (!edges) return [];
  const items: EdgeCountItem[] = [];
  for (const [key, count] of Object.entries(edges)) {
    if (!count || count <= 0) continue;
    const incoming = key.startsWith("<-");
    const type = incoming ? key.slice(2) : key;
    if (type === "PARENT_OF") continue;
    items.push({ type, direction: incoming ? "in" : "out", count });
  }
  return items.sort((a, b) => b.count - a.count || a.type.localeCompare(b.type) || a.direction.localeCompare(b.direction));
}

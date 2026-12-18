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
// parent from a proposal's input + result, mapping it to NodeGraph's props,
// and summarizing non-PARENT_OF edges.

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
    if (!refId && !parentRefId && !parentName && !name) return null;
    return {
      kind: "add",
      ...(refId ? { refId } : {}),
      ...(parentRefId ? { parentRefId } : {}),
      ...(parentName ? { parentName } : {}),
      ...(name ? { name } : {}),
      edgeType: edge ?? "PARENT_OF",
    };
  }

  return null;
}

/** Virtual id for a proposed Concept that does not exist in the graph yet. */
export const PROPOSED_CONCEPT_ID = "__proposed__";

export interface ConceptGraphConfig {
  /** Node to centre the left-to-right NodeGraph on (the Concept itself if it exists, else its parent). */
  refId: string;
  /** Which Concept ref_id "Open in Knowledge" opens. */
  knowledgeRefId: string;
  /** Virtual outgoing node when adding a Concept that does not exist in the graph yet. */
  proposed?: { id: string; name: string; nodeType: string; edgeType: string; badge: string };
  /** Badge shown on the centre node (e.g. "Editing" for a pending edit). */
  centerBadge?: string;
}

/** Compute the NodeGraph configuration for a Concept proposal, or null if no existing graph node is referenced. */
export function conceptGraphConfig(target: ConceptProposalTarget, status: string): ConceptGraphConfig | null {
  if (target.refId) {
    return {
      refId: target.refId,
      knowledgeRefId: target.refId,
      ...(target.kind === "edit" && status === "pending" ? { centerBadge: "Editing" } : {}),
    };
  }
  if (target.kind === "add" && target.parentRefId) {
    return {
      refId: target.parentRefId,
      knowledgeRefId: target.parentRefId,
      proposed: {
        id: PROPOSED_CONCEPT_ID,
        name: target.name || "New Concept",
        nodeType: "Concept",
        edgeType: target.edgeType ?? "PARENT_OF",
        badge: status === "rejected" ? "Not added" : "New",
      },
    };
  }
  return null;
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

/** True when a proposal code field carries unified diff lines (`+`/`-`/`@@`). */
export function isUnifiedDiffText(value: string): boolean {
  const lines = value.split("\n");
  if (lines.length < 2) return false;
  let hasAdd = false;
  let hasDel = false;
  for (const l of lines) {
    if (l.startsWith("@@ ")) return true;
    if (l.startsWith("+") && !l.startsWith("+++")) hasAdd = true;
    else if (l.startsWith("-") && !l.startsWith("---")) hasDel = true;
  }
  return hasAdd && hasDel;
}

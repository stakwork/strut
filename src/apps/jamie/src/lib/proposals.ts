// Who may accept a proposal, as the card draws it. A proposal only an admin
// accepts (`approver: "admin"`: installing a package) shows its viewer an
// Accept only when they are an admin of this strut server — `proposal/get`
// says (`viewer.admin`, from the app door); anyone else reads that an admin
// must approve it, and may still reject it. Until the live read says who the
// viewer is, neither shows: an Accept that would be refused, or a line an
// admin would not need.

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

// ── Inline Edit & Accept for Concept proposals ─────────────────────────────

export interface ConceptDraft {
  name: string;
  description: string;
  docs: string;
}

export interface ConceptTextEdit {
  property?: string;
  old: string;
  new: string;
}

export type ConceptEditTarget =
  | { kind: "add"; targetData: Record<string, unknown> }
  | { kind: "edit"; refId: string; nodeData: Record<string, unknown>; edits: ConceptTextEdit[] };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const asString = (v: unknown): string => (typeof v === "string" ? v : "");

/** Whether this proposal supports inline Concept editing (v1: inline
 *  `knowledge/add-page` and `knowledge/edit-page`; excludes link-only
 *  triplets, `knowledge/write-pages` for git-backed Concepts, and all other
 *  steps). */
export function conceptEditTarget(proposal: { step: string; input?: unknown } | undefined): ConceptEditTarget | undefined {
  if (!proposal || !isRecord(proposal.input)) return undefined;
  const input = proposal.input;
  if (proposal.step === "knowledge/add-page") {
    const edge = asString(input["edge_type"]).trim().toUpperCase().replace(/ /g, "_");
    const targetType = asString(input["target_type"]).trim().toLowerCase();
    const targetData = input["target_data"];
    if (edge !== "PARENT_OF" || targetType !== "concept" || !isRecord(targetData)) return undefined;
    return { kind: "add", targetData };
  }
  if (proposal.step === "knowledge/edit-page") {
    const refId = asString(input["ref_id"]).trim();
    if (!refId) return undefined;
    const nodeData = isRecord(input["node_data"]) ? input["node_data"] : {};
    const rawEdits = Array.isArray(input["edits"]) ? input["edits"] : [];
    const edits: ConceptTextEdit[] = rawEdits
      .filter((e): e is Record<string, unknown> => isRecord(e) && typeof e["old"] === "string" && typeof e["new"] === "string")
      .map((e) => ({ ...(typeof e["property"] === "string" ? { property: e["property"] } : {}), old: e["old"] as string, new: e["new"] as string }));
    return { kind: "edit", refId, nodeData, edits };
  }
  return undefined;
}

/** Exact-match text edits applied in order (mirrors `src/graph/text-edits.ts`). */
export function applyConceptEdits(props: Record<string, unknown>, edits: readonly ConceptTextEdit[]): Record<string, string> {
  const out: Record<string, string> = {};
  edits.forEach((e, i) => {
    const prop = e.property || "docs";
    const at = `edits[${i}]`;
    const now = prop in out ? out[prop] : props[prop];
    if (!e.old) throw new Error(`${at}: \`old\` is empty`);
    if (typeof now !== "string" || !now) throw new Error(`${at}: Concept has no ${prop} text to change`);
    const first = now.indexOf(e.old);
    if (first < 0) throw new Error(`${at}: proposed text no longer matches the current Concept`);
    if (now.indexOf(e.old, first + 1) >= 0) throw new Error(`${at}: proposed text matches more than once in ${prop}`);
    out[prop] = now.slice(0, first) + e.new + now.slice(first + e.old.length);
  });
  return out;
}

/** Pre-fill the inline form for a `knowledge/add-page` proposal. */
export function conceptDraftFromAdd(targetData: Record<string, unknown>): ConceptDraft {
  return {
    name: asString(targetData["name"]),
    description: asString(targetData["description"]),
    docs: asString(targetData["docs"]),
  };
}

/** Pre-fill the inline form for a `knowledge/edit-page` proposal with the full
 *  resulting name, description and docs (current Concept + proposed edits). */
export function conceptDraftFromEdit(
  current: { name?: string; properties?: Record<string, unknown> },
  target: Extract<ConceptEditTarget, { kind: "edit" }>,
): { draft: ConceptDraft; base: ConceptDraft } {
  const props = current.properties ?? {};
  const base: ConceptDraft = {
    name: current.name ?? asString(props["name"]),
    description: asString(props["description"]),
    docs: asString(props["docs"]),
  };
  const edited = target.edits.length ? applyConceptEdits({ ...props, docs: base.docs }, target.edits) : {};
  const draft: ConceptDraft = {
    name: typeof target.nodeData["name"] === "string" ? target.nodeData["name"] : base.name,
    description: typeof target.nodeData["description"] === "string" ? target.nodeData["description"] : base.description,
    docs: typeof target.nodeData["docs"] === "string" ? target.nodeData["docs"] : (edited["docs"] ?? base.docs),
  };
  return { draft, base };
}

/** Build the `proposal/decide` `input` override from inline edits.
 *  - `knowledge/add-page`: shallow-merges into `target_data` (preserving any
 *    extra keys, since `decideProposal` merges only one level deep).
 *  - `knowledge/edit-page`: emits a single full-replacement `edits` entry when
 *    the current Concept already has `docs` (satisfying `graph/_concept-page.ts`
 *    and guarding against stale overwrites), or `node_data.docs` when empty. */
export function conceptDecisionInput(
  target: ConceptEditTarget,
  draft: ConceptDraft,
  base?: ConceptDraft,
): { input: Record<string, unknown> } | { error: string } {
  const name = draft.name.trim();
  const description = draft.description.trim();
  const docs = draft.docs.trim();
  if (!name) return { error: "Name cannot be empty." };

  if (target.kind === "add") {
    return {
      input: {
        target_data: {
          ...target.targetData,
          name,
          description,
          docs,
        },
      },
    };
  }

  const current = base ?? { name: "", description: "", docs: "" };
  const nodeData: Record<string, unknown> = { ...target.nodeData };
  delete nodeData["docs"];
  if (name !== current.name) nodeData["name"] = name;
  else delete nodeData["name"];
  if (description !== current.description) nodeData["description"] = description;
  else delete nodeData["description"];

  const edits: ConceptTextEdit[] = [];
  if (current.docs.trim()) {
    if (docs !== current.docs) {
      edits.push({ property: "docs", old: current.docs, new: docs });
    }
  } else if (docs) {
    nodeData["docs"] = docs;
  }

  if (Object.keys(nodeData).length === 0 && edits.length === 0) {
    return { error: "No changes to save — edit at least one field or cancel." };
  }

  return {
    input: {
      node_data: nodeData,
      edits,
    },
  };
}

/** When an edited Concept proposal has been applied, reflect the saved values
 *  from `decision.input` (since `proposal.card` is frozen at proposal time). */
export function appliedConceptView(proposal: {
  step: string;
  status: string;
  card?: { title?: string; fields?: Array<{ label: string; value: string; kind?: "text" | "code" | "markdown" | "ref"; danger?: boolean; detail?: boolean }> };
  decision?: { input?: unknown };
}): { edited: boolean; title?: string; fields?: Array<{ label: string; value: string; kind?: "text" | "code" | "markdown" | "ref"; danger?: boolean; detail?: boolean }> } {
  if (proposal.status !== "applied" || !isRecord(proposal.decision?.input)) return { edited: false };
  const di = proposal.decision.input;
  const under = proposal.card?.fields?.find((f) => f.label === "Under");

  if (proposal.step === "knowledge/add-page" && isRecord(di["target_data"])) {
    const td = di["target_data"];
    const name = asString(td["name"]).trim();
    const description = asString(td["description"]).trim();
    const docs = asString(td["docs"]).trim();
    const fields = [
      ...(under ? [under] : []),
      ...(description ? [{ label: "Description", value: description }] : []),
      ...(docs ? [{ label: "Text", value: docs }] : []),
    ];
    return { edited: true, ...(name ? { title: `Add Concept: ${name}` } : {}), fields };
  }

  if (proposal.step === "knowledge/edit-page") {
    const nd = isRecord(di["node_data"]) ? di["node_data"] : {};
    const edits = Array.isArray(di["edits"]) ? di["edits"].filter((e): e is Record<string, unknown> => isRecord(e)) : [];
    const name = asString(nd["name"]).trim();
    const description = asString(nd["description"]).trim();
    const docsEdit = edits.find((e) => (!e["property"] || e["property"] === "docs") && typeof e["new"] === "string");
    const docs = typeof docsEdit?.["new"] === "string" ? (docsEdit["new"] as string).trim() : asString(nd["docs"]).trim();
    const fields = [
      ...(under ? [under] : []),
      ...(description ? [{ label: "Description", value: description }] : []),
      ...(docs ? [{ label: "Text", value: docs }] : []),
    ];
    return {
      edited: true,
      ...(name ? { title: `Edit Concept: ${name}` } : {}),
      ...(fields.length ? { fields } : {}),
    };
  }

  return { edited: false };
}

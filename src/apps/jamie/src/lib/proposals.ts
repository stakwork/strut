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

import type { EditableField } from "./types";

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
  "knowledge/delete-page": "Knowledge · delete concept",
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

export interface ParsedDiffRow {
  op: "ctx" | "add" | "del";
  a?: number;
  b?: number;
  text: string;
}

export interface ParsedDiffHunk {
  aStart: number;
  bStart: number;
  section?: string;
  gapBefore?: number;
  rows: ParsedDiffRow[];
}

export interface ParsedDiff {
  hunks: ParsedDiffHunk[];
  adds: number;
  dels: number;
  section?: string;
  truncated: boolean;
}

const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(?:\s+(.*))?$/;

/** Parse unified diff text (from `formatDiff`) into hunks with line numbers and counts. */
export function parseUnifiedDiff(value: string): ParsedDiff {
  const rawLines = value.replace(/\r\n/g, "\n").split("\n");
  const hunks: ParsedDiffHunk[] = [];
  let cur: ParsedDiffHunk | null = null;
  let aLine = 1;
  let bLine = 1;
  let prevBEnd = 0;
  let adds = 0;
  let dels = 0;
  let truncated = false;

  const ensureHunk = () => {
    if (!cur) {
      cur = { aStart: 1, bStart: 1, rows: [] };
      hunks.push(cur);
    }
    return cur;
  };

  for (const raw of rawLines) {
    if (raw.endsWith("… (see full input)")) {
      truncated = true;
    }
    const m = HUNK_RE.exec(raw);
    if (m) {
      const aStart = Number(m[1]);
      const bStart = Number(m[2]);
      const section = m[3]?.trim() || undefined;
      const gapBefore = prevBEnd > 0 && bStart > prevBEnd + 1 ? bStart - prevBEnd - 1 : hunks.length === 0 && bStart > 1 ? bStart - 1 : undefined;
      cur = { aStart, bStart, ...(section ? { section } : {}), ...(gapBefore ? { gapBefore } : {}), rows: [] };
      hunks.push(cur);
      aLine = aStart;
      bLine = bStart;
      continue;
    }
    if (raw.startsWith("+")) {
      const h = ensureHunk();
      h.rows.push({ op: "add", b: bLine++, text: raw.slice(1) });
      prevBEnd = bLine - 1;
      adds++;
    } else if (raw.startsWith("-")) {
      const h = ensureHunk();
      h.rows.push({ op: "del", a: aLine++, text: raw.slice(1) });
      dels++;
    } else if (raw.startsWith(" ")) {
      const h = ensureHunk();
      h.rows.push({ op: "ctx", a: aLine++, b: bLine++, text: raw.slice(1) });
      prevBEnd = bLine - 1;
    } else if (raw.length > 0) {
      const h = ensureHunk();
      h.rows.push({ op: "ctx", a: aLine++, b: bLine++, text: raw });
      prevBEnd = bLine - 1;
    }
  }

  const section = hunks.find((h) => h.section)?.section;
  return { hunks, adds, dels, ...(section ? { section } : {}), truncated };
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

/** For Add Concept proposals, return the editable `docs` field so the card can
 *  show it inline below the Concept tree by default. */
export function inlineDocsField(
  target: ConceptProposalTarget | null,
  editable: EditableField[] | undefined,
): EditableField | undefined {
  if (target?.kind !== "add" || !editable?.length) return undefined;
  return editable.find((f) => f.key === "docs");
}

/** Build the full edits map when an inline field draft differs from its original
 *  value (all editable fields are included so required fields pass validation). */
export function mergeInlineEdits(
  editable: EditableField[] | undefined,
  key: string,
  draft: string | null,
): Record<string, string> | undefined {
  if (draft === null || !editable?.length) return undefined;
  const field = editable.find((f) => f.key === key);
  if (!field || draft === field.value) return undefined;
  return Object.fromEntries(editable.map((f) => [f.key, f.key === key ? draft : f.value]));
}

/** Overlay an inline field draft onto `editable` so opening the full Edit form
 *  preserves text the user already typed. */
export function applyDraftToEditable(
  editable: EditableField[],
  key: string,
  draft: string | null,
): EditableField[] {
  if (draft === null) return editable;
  return editable.map((f) => (f.key === key ? { ...f, value: draft } : f));
}

export interface ProposalErrorDisplay {
  /** Short, human-readable note shown inline on the card. */
  summary: string;
  /** Raw technical error (git stderr, stack trace, etc.) tucked behind a toggle when it adds detail. */
  detail?: string;
  /** True only for uncaught exceptions or infrastructure failures (HTTP 5xx), which may use red. */
  uncaught: boolean;
}

const UNCAUGHT_ERROR_RE =
  /\b(?:HTTP\s+5\d\d|Internal Server Error|TypeError|ReferenceError|RangeError|SyntaxError|URIError|Unhandled(?:PromiseRejection)?|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOMEM|ENOSPC)\b/i;

/** True only for uncaught exceptions or infrastructure failures (reserving red strictly for those). */
export function isUncaughtError(raw: string | undefined): boolean {
  if (!raw) return false;
  return UNCAUGHT_ERROR_RE.test(raw);
}

/** Turn a proposal failure string (e.g. `push_rejected: ... — <raw git stderr>`) into
 *  a short plain-language note with optional collapsible technical details, reserving
 *  `uncaught: true` (red) strictly for uncaught exceptions and infrastructure failures. */
export function proposalErrorDisplay(raw: string | undefined): ProposalErrorDisplay | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;

  const codeMatch = /^([a-z][a-z0-9_]*):\s*([\s\S]+)$/.exec(trimmed);
  const code = codeMatch?.[1];
  const body = codeMatch?.[2]?.trim() ?? trimmed;

  if (code === "push_rejected") {
    const branchMatch = /the push to ([^\s]+) on /i.exec(body);
    const branch = branchMatch?.[1];
    if (/non-fast-forward|fetch first|moved on the remote|contains work that you do/i.test(body)) {
      return {
        summary: branch
          ? `Remote branch ${branch} has new commits. Pull the latest changes, then commit again.`
          : "The remote branch has new commits. Pull the latest changes, then commit again.",
        detail: trimmed,
        uncaught: false,
      };
    }
    return {
      summary: branch
        ? `Push to ${branch} was rejected by the remote repository.`
        : "Push was rejected by the remote repository.",
      detail: trimmed,
      uncaught: false,
    };
  }

  if (code === "no_push_permission") {
    return {
      summary: "Permission denied when pushing to the repository. Check your GitHub access or token.",
      detail: trimmed,
      uncaught: false,
    };
  }

  if (code === "package_repo_merging") {
    return {
      summary: "A previous pull has unresolved merge conflicts. Resolve them and pull before committing.",
      detail: trimmed,
      uncaught: false,
    };
  }

  if (code === "package_repo_unreachable") {
    return {
      summary: "Could not reach the remote repository. Check the URL and network connection.",
      detail: trimmed,
      uncaught: false,
    };
  }

  if (code === "package_repo_not_empty") {
    return {
      summary: "That repository already has commits. Use an empty repository to create a new one, or open it as an existing repo.",
      detail: trimmed,
      uncaught: false,
    };
  }

  if (code === "admin_required") {
    return {
      summary: ADMIN_MUST_APPROVE,
      ...(body && body !== ADMIN_MUST_APPROVE ? { detail: trimmed } : {}),
      uncaught: false,
    };
  }

  const uncaught = !code && isUncaughtError(trimmed);
  const dashIdx = body.indexOf(" — ");
  const nlIdx = body.indexOf("\n");
  const cut = dashIdx !== -1 && (nlIdx === -1 || dashIdx < nlIdx) ? dashIdx : nlIdx;
  if (cut > 0) {
    const head = body.slice(0, cut).trim();
    if (head && head.length <= 180) {
      const sentence = /[.!?]$/.test(head) ? head : `${head}.`;
      return {
        summary: sentence[0]!.toUpperCase() + sentence.slice(1),
        detail: trimmed,
        uncaught,
      };
    }
  }

  if (code) {
    const sentence = /[.!?]$/.test(body) ? body : `${body}.`;
    return {
      summary: sentence[0]!.toUpperCase() + sentence.slice(1),
      ...(trimmed !== body ? { detail: trimmed } : {}),
      uncaught: false,
    };
  }

  return { summary: trimmed, uncaught };
}

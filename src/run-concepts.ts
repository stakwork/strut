// The Concepts a run READ, folded from its log: the `nodes` each `step.end`
// carries (`withAccessedNodes`, src/core.ts), kept when the node is a
// Concept. Read off the log where strut already holds it — a conversation
// turn (`conversation/get`, src/conversations.ts) and a job's runs
// (`job/get`, src/job-index.ts) — so a page shows what was read without
// downloading a single log. Pure.
import type { RunEvent } from "./core.js";
import { seededMeta, type ConceptSources } from "./concept-sources.js";
import { CONCEPT_TYPE } from "./graph/seed-types.js";

/** How a run touched a Concept, strongest first: edited it (a proposed
 *  change), opened it, listed its neighbours, was given it (`context/concept`,
 *  `context/memory` and `context/pages`, the pages a turn is handed), or saw it in search results. */
export type ConceptUse = "proposed" | "opened" | "neighbors" | "injected" | "searched";

const ORDER: Record<ConceptUse, number> = { proposed: 0, opened: 1, neighbors: 2, injected: 3, searched: 4 };

/** One Concept a run read or was given. A search hit alone is not one: the
 *  run was shown it, not handed or reading it. */
export interface RunConcept {
  ref_id: string;
  name: string;
  /** Another strut's graph, as this strut names the peer. */
  peer?: string;
  /** Every way the run touched it, strongest first. */
  uses: ConceptUse[];
  /** When the run first read it; one it was only given, when it was given it. */
  at: string;
  /** The step of the run's plan (`job/status` `items`) under way when it
   *  first read it, by the step's words: absent when read before any plan. */
  step?: string;
  /** True when this Concept is sourced from git (strut's own or a package's). */
  seeded?: true;
  /** Repository the seeded Concept comes from (`host/owner/name`), when known. */
  seededRepo?: string;
}

/** The plan step under way in a `job/status` call's `items`: the one
 *  `doing`, else the first still to do, else the last. */
export function stepUnderWay(items: unknown): string | undefined {
  if (!Array.isArray(items)) return undefined;
  const steps = items.flatMap((i) => {
    const { text, state } = (i ?? {}) as { text?: unknown; state?: unknown };
    return typeof text === "string" && text ? [{ text, state }] : [];
  });
  return (steps.find((s) => s.state === "doing") ?? steps.find((s) => s.state === "todo") ?? steps.at(-1))?.text;
}

/** A `job/status` step or tool (`tool:job_status`, `job/status`). */
const isStatus = (stepType: string) => /^(tool:)?job[/_]status$/.test(stepType);

// The kit's rule for a write and a search (kit/src/folds/run-graph/project.ts
// `accessOf`, `isSearch`): the same words, so a page and the server agree.
const WRITE_RE = /(^|[/_-])(create|edit|update|delete|remove|write|merge|upsert|register|move)([/_-]|$)/;
const SEARCH_RE = /(^|[/_-])search([/_-]|$)/;

/** How a step or tool (`graph/graph-get`, `tool:graph_graph_neighbors`) touched the nodes it reported. */
export function conceptUse(stepType: string): ConceptUse {
  const tool = stepType.replace(/^tool:/, "").toLowerCase();
  const norm = tool.replace(/[/-]/g, "_");
  if (WRITE_RE.test(tool) || norm === "knowledge_add_page") return "proposed";
  if (norm.endsWith("_concept") || norm === "context_memory" || norm === "context_pages") return "injected";
  if (norm.includes("neighbor") || norm.includes("edges")) return "neighbors";
  if (SEARCH_RE.test(tool) || norm === "graph_find") return "searched";
  return "opened";
}

/** The Concepts a run read or was given, in the order it first did. */
export function runConcepts(events: readonly RunEvent[]): RunConcept[] {
  const byKey = new Map<string, { c: Omit<RunConcept, "uses" | "at" | "step">; uses: Set<ConceptUse>; read?: string; given?: string; step?: string }>();
  let step: string | undefined;
  for (const e of events) {
    if (e.type === "step.start" && isStatus(String(e["stepType"] ?? ""))) {
      step = stepUnderWay((e["input"] as { items?: unknown } | undefined)?.items) ?? step;
      continue;
    }
    if (e.type !== "step.end" || !Array.isArray(e["nodes"])) continue;
    const use = conceptUse(String(e["stepType"] ?? ""));
    for (const n of e["nodes"] as Array<{ ref_id?: unknown; node_type?: unknown; name?: unknown; peer?: unknown; seeded?: unknown; seededRepo?: unknown }>) {
      if (!n || typeof n.ref_id !== "string" || !n.ref_id || n.node_type !== CONCEPT_TYPE) continue;
      const peer = typeof n.peer === "string" && n.peer ? n.peer : undefined;
      const key = peer ? `@${peer}:${n.ref_id}` : n.ref_id;
      const name = typeof n.name === "string" ? n.name.trim() : "";
      const seeded = n.seeded === true ? (true as const) : undefined;
      const seededRepo = typeof n.seededRepo === "string" && n.seededRepo.trim() ? n.seededRepo.trim() : undefined;
      let entry = byKey.get(key);
      if (!entry) {
        byKey.set(key, (entry = {
          c: {
            ref_id: n.ref_id,
            name: name || n.ref_id.slice(0, 8),
            ...(peer ? { peer } : {}),
            ...(seeded ? { seeded } : {}),
            ...(seededRepo ? { seededRepo } : {}),
          },
          uses: new Set(),
        }));
      } else {
        if (name) entry.c.name = name;
        if (seeded) entry.c.seeded = true;
        if (seededRepo) entry.c.seededRepo = seededRepo;
      }
      entry.uses.add(use);
      if (use === "injected") entry.given ??= e.ts;
      else if (use !== "searched" && entry.read === undefined) {
        entry.read = e.ts;
        if (step !== undefined) entry.step = step;
      }
    }
  }
  const out: RunConcept[] = [];
  for (const { c, uses, read, given, step } of byKey.values()) {
    const at = read ?? given;
    if (at === undefined) continue;
    out.push({ ...c, uses: [...uses].sort((a, b) => ORDER[a] - ORDER[b]), at, ...(step !== undefined ? { step } : {}) });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/** Enrich local Concepts in `concepts` with `{ seeded, seededRepo? }` from the
 *  live graph when not already stamped on the run's log (so historical runs
 *  also display seeded status). Best effort: never throws. */
export async function enrichRunConcepts(
  concepts: RunConcept[],
  sources?: Pick<ConceptSources, "fromGitByRefs">,
): Promise<RunConcept[]> {
  if (!sources || !concepts.length) return concepts;
  const refs = concepts.filter((c) => !c.peer && !c.seeded).map((c) => c.ref_id);
  if (!refs.length) return concepts;
  try {
    const found = await sources.fromGitByRefs(refs);
    if (!found.size) return concepts;
    return concepts.map((c) => {
      if (c.peer || c.seeded) return c;
      const meta = seededMeta(found.get(c.ref_id));
      return meta ? { ...c, ...meta } : c;
    });
  } catch {
    return concepts;
  }
}

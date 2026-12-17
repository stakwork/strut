/**
 * A job's plan in the graph (plans/plan-nodes.md). A job that keeps a
 * `plan.md` with an items block at its top has one `Plan`, and a `PlanStep`
 * per item, written the way the file says them now: `readPlanFile` reads the
 * block (pure), `writePlan` writes the nodes and their edges. The projector
 * calls both at the end of each top-level run of a job, so the model never
 * calls a tool to keep the graph in step: it keeps its file. `readPlan`
 * reads it back for a card to draw (`job/plan`, Jamie's chart).
 *
 *   Plan ──IN_JOB──▶ StrutJob (the plan's)      Plan ──HAS_STEP──▶ PlanStep
 *   PlanStep ──AFTER──▶ PlanStep                PlanStep ──IN_JOB──▶ StrutJob
 *
 * A step no longer listed is deleted, and an `after` or a `job` no longer
 * named loses its edge. Nothing here keeps a status: a step's state is what
 * the plan says, "started" is a step with a job.
 */
import yaml from "js-yaml";
import type { GraphBackend } from "./backend.js";
import type { NodeInput } from "./node-writer.js";
import { composeNodeKey, sanitizeKeyValue } from "./node-writer.js";
import { PLAN_STEP_TYPE, PLAN_TYPE } from "./seed-types.js";

/** The file a job keeps its plan in, relative to its directory. */
export const PLAN_FILE = "plan.md";

/** An item's state, as the plan says it: `later` is what it leaves out. */
export const PLAN_STATES = ["planned", "later", "done", "dropped"] as const;
export type PlanState = (typeof PLAN_STATES)[number];

export interface PlanItem {
  id: string;
  title: string;
  summary?: string;
  state: PlanState;
  /** The ids of the items it comes after, each one of the plan's. */
  after: string[];
  /** The jobs it was done in. */
  jobs: string[];
}

export interface PlanFile {
  /** The block's `title`, else the file's first `# ` heading. */
  title?: string;
  /** The file below the block. */
  text: string;
  items: PlanItem[];
}

/** The search text a plan keeps of its file. */
export const PLAN_SUMMARY_MAX_CHARS = 2000;

const FRONT = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

/** A string, trimmed; nothing for anything else or an empty one. */
function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

/** One string or a list of them, trimmed, each once. */
function strs(v: unknown): string[] {
  const all = (Array.isArray(v) ? v : [v]).map(str).filter((s): s is string => !!s);
  return [...new Set(all)];
}

/** One `key: value`'s value as the block writes it: a `[a, b]` list, a
 *  value in matching quotes without them, else the text as it is. */
function looseValue(raw: string): string | string[] {
  const v = raw.trim();
  if (v.startsWith("[") && v.endsWith("]")) return v.slice(1, -1).split(",").map((x) => looseValue(x) as string).filter(Boolean);
  if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v.endsWith(v[0]!)) return v.slice(1, -1);
  return v;
}

/**
 * The block read line by line, for one that is not YAML: a model writes
 * titles as people say them, and `title: "Shared with me" list` or
 * `title: Step 1: orders` is not YAML, which would cost the whole plan.
 * `- key: value` starts an item, `key: value` sets one of its fields (a
 * field with no value takes the `- value` lines under it), and a line with
 * no indent sets the plan's own.
 */
function looseFront(block: string): Record<string, unknown> {
  const front: Record<string, unknown> = {};
  const items: Array<Record<string, unknown>> = [];
  let list: string[] | null = null;
  for (const line of block.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const top = /^(\w+):\s*(.*)$/.exec(line);
    if (top) {
      list = null;
      if (top[1] !== "items") front[top[1]!] = looseValue(top[2]!);
      continue;
    }
    const start = /^\s*-\s+(\w+):\s*(.*)$/.exec(line);
    const field = start ? null : /^\s+(\w+):\s*(.*)$/.exec(line);
    const entry = start ?? field;
    if (entry) {
      if (start) items.push({});
      const item = items[items.length - 1];
      if (!item) continue;
      if (entry[2]!.trim()) {
        item[entry[1]!] = looseValue(entry[2]!);
        list = null;
      } else item[entry[1]!] = list = [];
      continue;
    }
    const more = /^\s+-\s+(.*)$/.exec(line);
    if (more && list) list.push(looseValue(more[1]!) as string);
  }
  front["items"] = items;
  return front;
}

/**
 * The items block at the top of a plan file, or null when there is none or
 * it lists no item. Read with YAML's failsafe schema, so every value is text
 * (a job id of digits stays the id it is), and line by line when it is not
 * YAML (`looseFront`). An item needs an `id` and a `title`; a second item
 * whose id keys the same (`Order-Page`, `orderpage`) is left out; an unknown
 * `state` is `planned`; an `after` naming no item of the plan, or itself, is
 * dropped.
 */
export function readPlanFile(text: string): PlanFile | null {
  const m = FRONT.exec(text);
  if (!m) return null;
  let front: unknown;
  try {
    front = yaml.load(m[1]!, { schema: yaml.FAILSAFE_SCHEMA });
  } catch {
    front = looseFront(m[1]!);
  }
  if (!front || typeof front !== "object" || Array.isArray(front)) return null;
  const f = front as Record<string, unknown>;
  const items: PlanItem[] = [];
  const keys = new Set<string>();
  for (const raw of Array.isArray(f["items"]) ? f["items"] : []) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const o = raw as Record<string, unknown>;
    const id = str(o["id"]);
    const title = str(o["title"]);
    if (!id || !title) continue;
    const key = sanitizeKeyValue(id);
    if (!key || keys.has(key)) continue;
    keys.add(key);
    const state = (PLAN_STATES as readonly string[]).includes(String(o["state"] ?? "").trim().toLowerCase()) ? (String(o["state"]).trim().toLowerCase() as PlanState) : "planned";
    const summary = str(o["summary"]);
    items.push({ id, title, ...(summary ? { summary } : {}), state, after: strs(o["after"]), jobs: strs(o["job"]) });
  }
  if (!items.length) return null;
  const ids = new Set(items.map((i) => i.id));
  for (const i of items) i.after = i.after.filter((a) => a !== i.id && ids.has(a));
  const body = text.slice(m[0].length).trim();
  const title = str(f["title"]) ?? /^#\s+(.+)$/m.exec(body)?.[1]?.trim();
  return { ...(title ? { title } : {}), text: body, items };
}

/** The plan's key: the job id as hex, so two job ids never share a plan. */
export const planKeyOf = (job: string): string => Buffer.from(job, "utf8").toString("hex");

/** Does this graph hold `Plan` and `PlanStep` as strut seeds them? A graph
 *  that has its own type under either name (another key) gets no plans. */
export async function holdsPlans(backend: GraphBackend): Promise<boolean> {
  const [plan, step] = await Promise.all([backend.schemas.schema(PLAN_TYPE), backend.schemas.schema(PLAN_STEP_TYPE)]);
  return plan?.key_spec === "plan-plan_key" && step?.key_spec === "planstep-plan_key-item_id";
}

const cap = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

export function planNode(job: string, plan: PlanFile, fallbackTitle?: string): NodeInput {
  const summary = plan.text ? cap(plan.text, PLAN_SUMMARY_MAX_CHARS) : undefined;
  return {
    type: PLAN_TYPE,
    data: { plan_key: planKeyOf(job), job_id: job, title: plan.title ?? fallbackTitle ?? job, ...(summary ? { summary } : {}), path: PLAN_FILE },
  };
}

export function planStepNode(job: string, item: PlanItem, position: number): NodeInput {
  return {
    type: PLAN_STEP_TYPE,
    data: {
      plan_key: planKeyOf(job),
      item_id: item.id,
      job_id: job,
      title: item.title,
      ...(item.summary ? { summary: item.summary } : {}),
      state: item.state,
      position,
    },
  };
}

export interface WritePlanAt {
  /** The job that keeps the plan, and its `StrutJob`. */
  job: string;
  jobRef: string;
  /** The job's title, when the file names none. */
  title?: string;
  /** An item's job as a `StrutJob` ref_id, made when the graph has none;
   *  null when there is no such job. */
  jobRefOf: (job: string) => Promise<string | null>;
}

export interface WritePlanResult {
  planRef: string;
  steps: number;
  /** Steps deleted: the plan no longer lists them. */
  removed: number;
}

/**
 * The plan and its steps as the file says them now. Upserts the `Plan`
 * (`IN_JOB` its job) and each step (`HAS_STEP`, in the file's order), deletes
 * a step the plan held that the file no longer lists, and sets each step's
 * `AFTER` and `IN_JOB` edges to exactly the ones the file names: an edge
 * already there is left, a missing one written, one no longer named deleted.
 * A job the graph cannot find gets no edge.
 */
export async function writePlan(backend: GraphBackend, plan: PlanFile, at: WritePlanAt): Promise<WritePlanResult> {
  const [planNodeRef] = await backend.nodes.writeMany([planNode(at.job, plan, at.title)], "upsert");
  const planRef = planNodeRef!.ref_id;
  const written = await backend.nodes.writeMany(
    plan.items.map((item, i) => planStepNode(at.job, item, i + 1)),
    "upsert",
  );
  const stepRef = new Map(plan.items.map((item, i) => [item.id, written[i]!.ref_id]));
  await backend.edges.writeMany([
    { edge: "IN_JOB", source_ref_id: planRef, target_ref_id: at.jobRef },
    ...written.map((w) => ({ edge: "HAS_STEP", source_ref_id: planRef, target_ref_id: w.ref_id })),
  ]);

  // The steps the plan held that the file no longer lists.
  const keep = new Set(written.map((w) => w.ref_id));
  const held = await backend.reader.neighbors(planRef, { edge_types: ["HAS_STEP"], direction: "forward", limit: 1000 });
  let removed = 0;
  for (const n of held.nodes) {
    if (n.node_type !== PLAN_STEP_TYPE || keep.has(n.ref_id)) continue;
    if (await backend.nodes.deleteNode(n.ref_id, { reason: "no longer in the plan" })) removed++;
  }

  // Each step's AFTER and IN_JOB edges, exactly as the file names them.
  const jobRefs = new Map<string, string | null>();
  for (const id of new Set(plan.items.flatMap((i) => i.jobs))) jobRefs.set(id, id === at.job ? at.jobRef : await at.jobRefOf(id));
  for (const item of plan.items) {
    const source = stepRef.get(item.id)!;
    const want = [
      ...item.after.map((a) => ({ edge: "AFTER", target: stepRef.get(a)! })),
      ...item.jobs.flatMap((j) => (jobRefs.get(j) ? [{ edge: "IN_JOB", target: jobRefs.get(j)! }] : [])),
    ];
    const wanted = new Set(want.map((w) => `${w.edge}\u0000${w.target}`));
    const have = await backend.reader.neighbors(source, { edge_types: ["AFTER", "IN_JOB"], direction: "forward", limit: 1000 });
    const present = new Set<string>();
    for (const e of have.edges) {
      if (e.source !== source) continue;
      const k = `${e.edge_type}\u0000${e.target}`;
      if (wanted.has(k)) present.add(k);
      else await backend.edges.delete(e.ref_id);
    }
    const missing = want.filter((w) => !present.has(`${w.edge}\u0000${w.target}`));
    if (missing.length) await backend.edges.writeMany(missing.map((w) => ({ edge: w.edge, source_ref_id: source, target_ref_id: w.target })));
  }
  return { planRef, steps: written.length, removed };
}

/** A plan as the graph holds it, for a card to draw (Jamie's chart). */
export interface PlanView {
  title: string;
  /** In the plan's order. */
  items: Array<Pick<PlanItem, "id" | "title" | "state" | "after" | "jobs">>;
}

/**
 * A job's plan as the graph holds it: its title, and each step in the
 * plan's order with its state, the items it comes after (`AFTER`) and the
 * jobs it was done in (`IN_JOB`, by job id). Null when the graph holds no
 * plan of that job, or no `Plan` as strut seeds it.
 */
export async function readPlan(backend: GraphBackend, job: string): Promise<PlanView | null> {
  const schema = await backend.schemas.schema(PLAN_TYPE);
  if (schema?.key_spec !== "plan-plan_key") return null;
  const plan = await backend.reader.getNodeByKey(PLAN_TYPE, composeNodeKey(schema, { plan_key: planKeyOf(job) }));
  if (!plan) return null;
  const held = await backend.reader.neighbors(plan.ref_id, { edge_types: ["HAS_STEP"], direction: "forward", limit: 1000 });
  const steps = held.nodes
    .filter((n) => n.node_type === PLAN_STEP_TYPE && n.ref_id !== plan.ref_id)
    .sort((a, b) => Number(a.properties["position"] ?? 0) - Number(b.properties["position"] ?? 0));
  const idOf = new Map(steps.map((s) => [s.ref_id, String(s.properties["item_id"])]));
  const items = await Promise.all(
    steps.map(async (s) => {
      const out = await backend.reader.neighbors(s.ref_id, { edge_types: ["AFTER", "IN_JOB"], direction: "forward", limit: 1000 });
      const jobOf = new Map(out.nodes.filter((n) => n.node_type === "StrutJob").map((n) => [n.ref_id, n.properties["job_id"]]));
      const after: string[] = [];
      const jobs: string[] = [];
      for (const e of out.edges) {
        if (e.source !== s.ref_id) continue;
        if (e.edge_type === "AFTER" && idOf.has(e.target)) after.push(idOf.get(e.target)!);
        const j = e.edge_type === "IN_JOB" ? jobOf.get(e.target) : undefined;
        if (typeof j === "string" && j) jobs.push(j);
      }
      const state = String(s.properties["state"] ?? "");
      return {
        id: idOf.get(s.ref_id)!,
        title: String(s.properties["title"] ?? idOf.get(s.ref_id)),
        state: (PLAN_STATES as readonly string[]).includes(state) ? (state as PlanState) : "planned",
        after,
        jobs,
      };
    }),
  );
  return { title: String(plan.properties["title"] ?? job), items };
}

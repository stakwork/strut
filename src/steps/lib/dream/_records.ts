import { createHash } from "node:crypto";
import type { GraphBackend } from "../../../graph/backend.js";
import { FIND_LIMIT_MAX, findNodes, type FoundNode } from "../../../graph/find.js";
import type { NodeSchema } from "../../../graph/schema-resolver.js";
import { isGenericProperty } from "../../../graph/strut-schemas.js";
import { nodeTitle, titleFields } from "../../../graph/title.js";
import { isTrialJob } from "../../../jobs.js";
import { isSystemWorkflow } from "../../../system-workflows.js";
import { cut, flat, kindWords, LOG_TYPES, VERSION_TYPES } from "../context/_picked.js";
import type { ChangePoint, SeenRecord } from "./_state.js";

/**
 * One type's records as `dream/changes` reads them: each with its own values
 * and what it links to, in the order they last changed, oldest first, from
 * the point the last dream read to. A record is new, or it WAITS, and then
 * the point stays before it so that it comes again (`changedOf`):
 *
 *  - one still changing, for one dream: the next takes it as it stands;
 *  - one that is a day's (its type's key names the day), until the day is over;
 *  - one read less than a day ago of which only counts and times moved since.
 *
 * One that says what it said when it was last read is not new, however often
 * it is written, nor is strut's own housekeeping, nor what the dream made,
 * nor the job a trial ran as: a case run again is no work done here.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A record that changed this lately may still be changing, and one stamped
 *  just before a read may be stored just after it: no point passes this. */
const SETTLE_MS = 10 * 60_000;
/** After a day is over, how long what is kept about it may still be written. */
const DAY_END_MS = 2 * HOUR;
/** The most records of a type one dream looks through. */
const SCAN_MAX = 2000;
/** One value, all of a record's values, and its links. */
const VALUE_MAX = 300;
const VALUES_MAX = 1500;
const LINKS_MAX = 12;

/** A record's own bookkeeping, which says nothing to a reader: ids, keys, where a log is. */
const BOOKKEEPING = /(^|_)(id|key|ref|hash|json|path)$/;
/** What the writer stamps on a link. */
const EDGE_STAMPS = new Set(["created_at", "updated_at", "created_by", "namespace", "importance", "deleted_at"]);

export interface ChangedLink {
  /** The link's type, and whether it goes out from the record. */
  edge: string;
  out: boolean;
  ref_id: string;
  node_type: string;
  title: string;
  /** What the link itself says. */
  says?: string;
}

export interface ChangedRecord {
  ref_id: string;
  node_type: string;
  title: string;
  /** When it was made or last changed. */
  at: string;
  values: Record<string, string>;
  links: ChangedLink[];
  /** It has more links than these. */
  more?: true;
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/:\d\d\.\d{3}Z$/, "Z");
const titleOf = (n: { ref_id: string; name?: string; properties: Record<string, unknown> }, schema: NodeSchema | null) =>
  cut(flat(nodeTitle(n.properties, schema?.title_key) || n.name || n.ref_id), VALUE_MAX);

/** A value as a reader sees it; undefined when it says nothing. */
function words(name: string, value: unknown, type = ""): string | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  if (typeof value === "number") {
    // Epoch seconds, as a datetime is stored; milliseconds where something keeps them.
    const time = /datetime/.test(type) || /(^|_)at$/.test(name);
    return time && value > 1e9 ? iso(value > 1e11 ? value : value * 1000) : String(value);
  }
  if (Array.isArray(value)) return value.length ? cut(flat(value.map(String).join(", ")), VALUE_MAX) : undefined;
  if (typeof value === "object") return undefined;
  return cut(flat(String(value)), VALUE_MAX) || undefined;
}

/** What a record says for itself: its type's own attributes, short. */
function valuesOf(p: Record<string, unknown>, schema: NodeSchema): Record<string, string> {
  const title = new Set(titleFields(schema.title_key || "name"));
  const out: Record<string, string> = {};
  let left = VALUES_MAX;
  for (const [name, type] of Object.entries(schema.attributes)) {
    if (title.has(name) || name === "unique_source_id" || BOOKKEEPING.test(name) || isGenericProperty(name)) continue;
    const said = words(name, p[name], type);
    if (said === undefined || said.length > left) continue;
    out[name] = said;
    left -= said.length;
  }
  return out;
}

/** What a record links to one hop out, as the graph holds it now: a link
 *  added since the record changed is among them. */
async function linksOf(b: GraphBackend, ref: string): Promise<{ links: ChangedLink[]; more?: true }> {
  // Logs of what ran, and versions: neither says what happened.
  const { nodes, edges } = await b.reader.neighbors(ref, { exclude_node_types: [...LOG_TYPES, ...VERSION_TYPES], limit: LINKS_MAX + 1 });
  const links: ChangedLink[] = [];
  for (const e of edges) {
    const out = e.source === ref;
    const other = nodes.find((n) => n.ref_id === (out ? e.target : e.source));
    if (!other?.node_type || other.ref_id === ref) continue;
    const says = Object.entries(e.properties).flatMap(([k, v]) => {
      const said = EDGE_STAMPS.has(k) ? undefined : words(k, v);
      return said ? [`${k} ${said}`] : [];
    });
    links.push({
      edge: e.edge_type,
      out,
      ref_id: other.ref_id,
      node_type: other.node_type,
      title: titleOf(other, await b.schemas.schema(other.node_type).catch(() => null)),
      ...(says.length ? { says: says.join(", ") } : {}),
    });
  }
  return { links: links.slice(0, LINKS_MAX), ...(links.length > LINKS_MAX ? { more: true as const } : {}) };
}

/** Whether all a record is about is strut's own housekeeping (a workflow
 *  strut ships and schedules): the dream's own last run is such a one, and
 *  reading of it every time would leave it never with nothing to read. */
const housekeeping = (links: readonly ChangedLink[]) => links.length > 0 && links.every((l) => l.node_type === "StrutWorkflow" && isSystemWorkflow(l.title));

/** What a record says, as two prints: its words and links alone, and with
 *  every count and time. */
function printsOf(p: Record<string, unknown>, r: Pick<ChangedRecord, "title" | "values" | "links">): { words: string; all: string } {
  const print = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex").slice(0, 16);
  const links = r.links.map((l) => [l.edge, l.out, l.ref_id, l.says ?? ""].join(" ")).sort();
  const said = Object.entries(r.values).filter(([k]) => typeof p[k] !== "number");
  return { words: print([r.title, said, r.links.map((l) => [l.edge, l.out, l.ref_id].join(" ")).sort()]), all: print([r.title, r.values, links]) };
}

/** The attribute of a type's key that is a day, when its records are kept one per day. */
const dayField = (schema: NodeSchema) => schema.key_spec.split("-").slice(1).find((f) => /(^|_)day$/i.test(f) && f in schema.attributes);
/** Is the day a record is about over, and nothing more to be written on it? */
const dayOver = (value: unknown, now: number) => {
  const day = typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value) ? Date.parse(value) : NaN;
  return Number.isNaN(day) || day + DAY + DAY_END_MS <= now;
};

/** A record as a block of the dream's prompt. */
export const renderRecord = (r: ChangedRecord): string =>
  [
    `[${kindWords(r.node_type)} "${r.title}" · changed ${r.at} · ref ${r.ref_id}]`,
    ...Object.entries(r.values).map(([k, v]) => `${k}: ${v}`),
    ...r.links.map((l) => {
      const other = `${kindWords(l.node_type)} "${l.title}" (ref ${l.ref_id})`;
      return `${l.out ? `${l.edge} ${other}` : `${other} ${l.edge} this`}${l.says ? `: ${l.says}` : ""}`;
    }),
    ...(r.more ? ["and more links"] : []),
  ].join("\n");

/** A record that is new to the dream, and what is remembered once it is read. */
export interface NewRecord {
  record: ChangedRecord;
  text: string;
  seen: SeenRecord;
  /** Where to read from again when it is not taken: just before it. */
  before: ChangePoint;
}

/** What changed of one type. */
export interface Changed {
  /** Oldest first, at most `limit`. */
  fresh: NewRecord[];
  /** Those found still changing, for the next dream to take. */
  changing: Record<string, SeenRecord>;
  /** How far this read is done with, when every one of `fresh` is taken. */
  point: ChangePoint;
  /** More changed than this read looked at. */
  more: boolean;
}

const pointOf = (n: FoundNode): ChangePoint => ({ at: new Date(stampOf(n)).toISOString(), ref: n.ref_id });
const stampOf = (n: FoundNode) => Number(n.properties["updated_at"]);

/** The records of a type past a point, in the order they last changed. */
async function* past(b: GraphBackend, type: string, from: ChangePoint, until: number): AsyncGenerator<FoundNode> {
  for (let at = from; ; ) {
    const ms = Date.parse(at.at);
    // One write stamps all its records alike: first the rest of those.
    const tied = at.ref ? (await findNodes(b, { node_type: type, where: { updated_at: ms, ref_id: { gt: at.ref } }, orderBy: "updated_at", limit: FIND_LIMIT_MAX })).nodes : [];
    const nodes = tied.length ? tied : (await findNodes(b, { node_type: type, where: { updated_at: { gt: ms, lte: until } }, orderBy: "updated_at", limit: FIND_LIMIT_MAX })).nodes;
    if (!nodes.length) return;
    yield* nodes;
    if (!tied.length && nodes.length < FIND_LIMIT_MAX) return;
    at = pointOf(nodes[nodes.length - 1]!);
  }
}

/** What changed of `type` since `from`. Throws a `FindError` for a type this
 *  reader does not see. */
export async function changedOf(
  b: GraphBackend,
  type: string,
  schema: NodeSchema,
  q: { from: ChangePoint; seen: Record<string, SeenRecord>; now: number; limit: number; /** The dream's workflow. */ own: string },
): Promise<Changed> {
  const at = new Date(q.now).toISOString();
  const changing: Changed["changing"] = {};
  const day = dayField(schema);

  /** A record's text when it is new; else whether it is done with, or waits. */
  const read = async (n: FoundNode): Promise<Omit<NewRecord, "before"> | "done" | "waits"> => {
    const stamp = stampOf(n);
    const last = q.seen[n.ref_id];
    if (last?.read?.stamp === stamp || n.properties["workflow_name"] === q.own || isTrialJob(n.properties["job_id"])) return "done";
    if (day && !dayOver(n.properties[day], q.now)) return "waits";
    const linked = await linksOf(b, n.ref_id);
    if (housekeeping(linked.links)) return "done";
    if (!last && stamp > q.now - SETTLE_MS) {
      changing[n.ref_id] = { at };
      return "waits";
    }
    const record: ChangedRecord = { ref_id: n.ref_id, node_type: type, title: titleOf(n, schema), at: iso(stamp), values: valuesOf(n.properties, schema), ...linked };
    const prints = printsOf(n.properties, record);
    if (last?.read?.all === prints.all) return "done";
    if (last?.read?.words === prints.words && Date.parse(last.at) > q.now - DAY) return "waits";
    return { record, text: renderRecord(record), seen: { at, read: { stamp, ...prints } } };
  };

  // One stamped before the settling time may be stored after this read, so no point passes it.
  const settled = q.now - SETTLE_MS;
  const start = Date.parse(q.from.at) > settled ? q.from : { at: new Date(settled).toISOString() };
  const settle = (p: ChangePoint) => (Date.parse(p.at) > settled ? start : p);

  const fresh: NewRecord[] = [];
  let point = q.from;
  let held = false; // one waits: the point stays before it
  let more = false;
  let looked = 0;
  for await (const n of past(b, type, q.from, q.now)) {
    if (fresh.length === q.limit || looked++ === SCAN_MAX) {
      held = more = true;
      break;
    }
    const r = await read(n);
    if (typeof r === "object") fresh.push({ ...r, before: settle(point) });
    if (r === "waits") held = true;
    if (!held) point = pointOf(n);
  }
  return { fresh, changing, point: held ? settle(point) : start, more };
}

/**
 * Work ABOUT a node (plans/work-about-a-node.md): a chat or a job linked to
 * any graph node — a canvas card, a customer, a legal matter. The link is
 * kept on the chat's or the job's own record (`about`), so a chat's link is
 * as private as the chat, and reading either reads its links with no graph
 * scan. Strut knows no app's node types: an app says which it opens
 * (app.yaml `opens`), and a node no app opens opens in Knowledge.
 *
 * A removed link stays, marked `removed`: readers leave it out, and a
 * workflow's run may not put it back (a person said no). A person may.
 */

/** One link, as a record keeps it. */
export interface AboutLink {
  /** The node's ref_id. */
  node: string;
  /** Who linked it: a person (their actor), or the workflow whose run did. */
  by: string;
  /** A workflow's run linked it, not a person. */
  auto?: true;
  /** Why, in a few words: shown beside the link. */
  why?: string;
  at: string;
  /** Unlinked: by whom, and when. */
  removed?: { by: string; at: string };
}

/** Who asks for a change: a person in a page, or a workflow's run. */
export interface AboutBy {
  by: string;
  auto?: boolean;
}

/** A link's change. */
export interface AboutChange {
  node: string;
  why?: string;
  /** Unlink: kept, marked removed. */
  remove?: boolean;
}

/** The links of a record: a list, or a record from before the list kept
 *  one node's ref_id (`conversation/start`'s `about`). Anything else is none. */
export function aboutLinks(v: unknown): AboutLink[] {
  if (typeof v === "string") return v ? [{ node: v, by: "", at: "" }] : [];
  if (!Array.isArray(v)) return [];
  return v.filter((l): l is AboutLink => !!l && typeof l === "object" && typeof (l as AboutLink).node === "string" && !!(l as AboutLink).node);
}

/** The links not removed. */
export function liveLinks(v: unknown): AboutLink[] {
  return aboutLinks(v).filter((l) => !l.removed);
}

/** The nodes the live links name, each once. */
export function aboutNodes(v: unknown): string[] {
  return [...new Set(liveLinks(v).map((l) => l.node))];
}

/** A node's ref_id, at most. */
export const ABOUT_NODE_MAX = 200;
/** A reason, at most. */
export const ABOUT_WHY_MAX = 300;

/**
 * The links after a change, or `null` when it changes nothing (the link is
 * there, or already removed). Linking what was removed: a person's link
 * replaces the removal; a workflow's run is refused, with why. Unlinking a
 * node with no link keeps a removal all the same, so a run never adds it.
 */
export function changeLinks(prev: unknown, change: AboutChange, by: AboutBy, now = new Date().toISOString()): AboutLink[] | null {
  const node = change.node.trim();
  if (!node || node.length > ABOUT_NODE_MAX) throw new Error(`about: a node is its ref_id, 1 to ${ABOUT_NODE_MAX} characters`);
  const why = change.why?.replace(/\s+/g, " ").trim().slice(0, ABOUT_WHY_MAX);
  const links = aboutLinks(prev);
  const i = links.findIndex((l) => l.node === node);
  const had = i >= 0 ? links[i]! : undefined;
  if (change.remove) {
    if (had?.removed) return null;
    const removed = { by: by.by, at: now };
    const next = had ? { ...had, removed } : { node, by: by.by, ...(by.auto ? { auto: true as const } : {}), at: now, removed };
    return i >= 0 ? links.map((l, j) => (j === i ? next : l)) : [...links, next];
  }
  if (had && !had.removed) return null;
  if (had?.removed && by.auto) {
    throw new Error(`about: ${node} was unlinked by ${had.removed.by} at ${had.removed.at}; only a person links it again`);
  }
  const link: AboutLink = { node, by: by.by, ...(by.auto ? { auto: true as const } : {}), ...(why ? { why } : {}), at: now };
  return i >= 0 ? links.map((l, j) => (j === i ? link : l)) : [...links, link];
}

/** A link as a reader gets it: the node's name, type and status, and how
 *  to open it. */
export interface AboutView {
  node: string;
  type?: string;
  name?: string;
  /** The node's `status`, when it has one. */
  status?: string;
  why?: string;
  by: string;
  auto?: true;
  at: string;
  /** A link that opens the node in the app that shows its type:
   *  `?app=<name>&input=node%3D<ref_id>`. */
  open: string;
}

/** The app strut opens a node in when no app says it opens its type. */
export const ABOUT_FALLBACK_APP = "strut/knowledge";

/** The link that opens `node` in `app`, as Jamie opens a Concept page in
 *  Knowledge. */
export function openLink(app: string, node: string): string {
  return `?app=${encodeURIComponent(app)}&input=${encodeURIComponent(`node=${node}`)}`;
}

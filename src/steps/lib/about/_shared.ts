/**
 * The `about/*` steps and the reads that name a chat's or a job's links
 * (plans/work-about-a-node.md). The links live on the records
 * (src/about.ts); this is who makes one, and how a reader sees one: the
 * node's name, type and status from the graph, and the app that opens it.
 */
import type { StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import type { AppsCapability } from "../../../apps/apps.js";
import type { ConversationsCapability } from "../../../conversations.js";
import { jobRoot, linkJob } from "../../../jobs.js";
import { idProblem } from "../../../session-store.js";
import { ABOUT_FALLBACK_APP, openLink, type AboutBy, type AboutLink, type AboutView } from "../../../about.js";
import { pageCall } from "../../../run-step.js";
import { deriveNodeName, graphCtx } from "../graph/_shared.js";

/** Who makes a link: the viewer in a page's own call (a person's click),
 *  else the workflow whose run it is — an automatic link, which may not
 *  bring back one a person removed. */
export function linker(ctx: Partial<Pick<StepContext, "app" | "nested" | "path" | "workflow" | "actor" | "package">>): AboutBy {
  if (pageCall(ctx) && ctx.actor) return { by: ctx.actor };
  return { by: ctx.workflow ?? ctx.package ?? ctx.app?.name ?? "a workflow", auto: true };
}

/** What a reader is told of a node. */
export interface NodeFacts {
  type?: string;
  name?: string;
  status?: string;
}

/** The links as a reader sees them: each node named, a node the graph no
 *  longer has left out, and each opened by the app that says it opens its
 *  type, else Knowledge. Pure: `nodes` and `opens` are read by the caller. */
export function aboutViews(links: readonly AboutLink[], nodes: ReadonlyMap<string, NodeFacts>, opens: ReadonlyMap<string, string>): AboutView[] {
  const out: AboutView[] = [];
  for (const l of links) {
    const n = nodes.get(l.node);
    if (!n) continue;
    out.push({
      node: l.node,
      ...(n.type ? { type: n.type } : {}),
      ...(n.name ? { name: n.name } : {}),
      ...(n.status ? { status: n.status } : {}),
      ...(l.why ? { why: l.why } : {}),
      by: l.by,
      ...(l.auto ? { auto: true as const } : {}),
      at: l.at,
      open: openLink((n.type && opens.get(n.type)) || ABOUT_FALLBACK_APP, l.node),
    });
  }
  return out;
}

/** How long `appsOpening` is kept: a page polls a chat and its jobs. */
const OPENS_TTL_MS = 30_000;
const opening = new WeakMap<object, { at: number; map: Promise<Map<string, string>> }>();

/** Node type → the app that opens it (app.yaml `opens`), over the live
 *  versions of the apps here, kept for `OPENS_TTL_MS` per apps service. Two
 *  apps that open one type: the first by name. */
export function appsOpening(services: unknown): Promise<Map<string, string>> {
  const apps = (services as { apps?: AppsCapability } | undefined)?.apps;
  if (!apps) return Promise.resolve(new Map());
  const kept = opening.get(apps);
  if (kept && Date.now() - kept.at < OPENS_TTL_MS) return kept.map;
  const map = (async () => {
    const out = new Map<string, string>();
    const names = (await apps.list().catch(() => [])).map((a) => a.name).sort();
    for (const name of names) {
      const m = await apps.manifestOf(name).catch(() => null);
      for (const type of m?.manifest.opens ?? []) if (!out.has(type)) out.set(type, name);
    }
    return out;
  })();
  opening.set(apps, { at: Date.now(), map });
  return map;
}

/** The nodes' facts from the graph, read once each. None when there is no
 *  graph to read. */
async function nodeFacts(ctx: StepContext, refs: readonly string[]): Promise<Map<string, NodeFacts>> {
  const out = new Map<string, NodeFacts>();
  if (!refs.length) return out;
  try {
    const b = await graphCtx(ctx as StepContext<StrutCapabilities>);
    await Promise.all(
      refs.map(async (ref) => {
        const raw = await b.reader.getNode(ref).catch(() => null);
        if (!raw) return;
        const props = (raw.properties ?? {}) as Record<string, unknown>;
        const status = typeof props["status"] === "string" && props["status"].trim() ? props["status"].trim() : undefined;
        out.set(ref, { type: raw.node_type, name: deriveNodeName(raw, props) || undefined, ...(status ? { status } : {}) });
      }),
    );
  } catch {
    // No graph here: no node can be named.
  }
  return out;
}

/** A record's live links as a reader sees them (`aboutViews`). */
export async function readAbout(ctx: StepContext, links: readonly AboutLink[] | undefined): Promise<AboutView[]> {
  if (!links?.length) return [];
  const [nodes, opens] = await Promise.all([nodeFacts(ctx, [...new Set(links.map((l) => l.node))]), appsOpening(ctx.services)]);
  return aboutViews(links, nodes, opens);
}

/** `about/link` and `about/unlink`: one chat's or one job's link changed. */
export async function changeAbout(
  cfg: { node: string; chat?: string; job?: string; why?: string },
  ctx: StepContext,
  remove: boolean,
): Promise<{ about: AboutLink[] }> {
  const type = remove ? "about/unlink" : "about/link";
  if (!!cfg.chat === !!cfg.job) throw new Error(`${type}: name one chat or one job`);
  if (ctx.trial) throw new Error(`${type}: a trial changes nothing outside itself`);
  const by = linker(ctx);
  const change = { node: cfg.node, ...(cfg.why ? { why: cfg.why } : {}), ...(remove ? { remove: true } : {}) };
  if (cfg.chat) {
    const conversations = (ctx.services as { conversations?: ConversationsCapability } | undefined)?.conversations;
    if (!conversations?.link) throw new Error(`${type} needs the conversation index (ctx.services.conversations). The standard strut server provides it.`);
    // A person's: a chat they may read. A workflow's run: any chat here.
    const viewer = by.auto ? undefined : { actor: by.by, ...(ctx.app ? { person: true as const } : {}) };
    return { about: await conversations.link({ session: cfg.chat, ...change }, { ...by, ...(viewer ? { viewer } : {}) }) };
  }
  const dataDir = (ctx.services as Partial<StrutCapabilities> | undefined)?.dataDir;
  if (!dataDir) throw new Error(`${type} needs the server's data directory (ctx.services.dataDir) to find the job`);
  if (idProblem(cfg.job!)) throw new Error(`${type}: no job "${cfg.job}"`);
  const about = await linkJob(jobRoot(dataDir, cfg.job!), cfg.job!, change, by);
  await jobAboutInGraph(ctx, cfg.job!, about);
  return { about };
}

/** The job's links as its `ABOUT` edges in the graph, at once, so a link on
 *  a finished job is there without waiting for its next turn. Nothing when
 *  there is no graph or no node for the job; a failure never costs the link. */
async function jobAboutInGraph(ctx: StepContext, job: string, about: readonly AboutLink[]): Promise<void> {
  try {
    const b = await graphCtx(ctx as StepContext<StrutCapabilities>);
    const { writeJobAboutOf } = await import("../../../graph/projector.js");
    await writeJobAboutOf(b, job, about.map((l) => l.node));
  } catch {
    // No graph here, or the write failed: the record holds the link.
  }
}

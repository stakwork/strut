/**
 * What an agent's READ tools show of a peer (plans/federation.md §3): a run,
 * the runs of a workflow, a search over them, a step, and a graph node, read
 * off the peer's own GET routes — which any peer credential opens — in the
 * shape the same tool gives for this strut. Nothing runs on the peer: no
 * launch, no model turn there. `peer` on `meta/get-run`, `meta/list-runs`,
 * `meta/search-runs`, `meta/get-step`, `meta/list-steps` and
 * `graph/graph-get` lands here; a peer's workflows are read by peers.ts
 * (`listPeerWorkflows`, `readPeerWorkflow`), as the builder chat's are.
 *
 * A run is read through `peerRuns`: the three reads the run view, the run
 * list and the run search are built from (authoring.ts), served over HTTP,
 * so a peer's run comes back as a local one does.
 * A graph node is the peer's own graph/graph-get, which its `GET /graph/get`
 * runs for a caller that may run no step there.
 *
 * The SEALED rule holds across the call (src/sealed.ts): a workflow sealed
 * on the peer keeps its runs from these tools, as it keeps them from the
 * peer's own. The peer's routes do not refuse a peer credential a sealed
 * run (a peer reads every GET route), so the refusal is made here — a rule
 * of this strut's tools, like the local one, not a wall on the peer.
 */

import { listRunSummaries, readRun, searchRunEvents, type RunSearchOptions } from "./authoring.js";
import { withAccessedNodes, type RunEvent, type RunSummary } from "./core.js";
import { conceptVersionOf } from "./graph/concept-version.js";
import { errorText, type PeersCapability } from "./peers.js";
import type { RunViewOptions } from "./run-view.js";
import { isSealedStep } from "./sealed.js";
import { stepTypeOfRunKey, type RunStore } from "./store.js";

const enc = encodeURIComponent;

/** A GET on the peer that must answer: anything but 2xx is thrown with the
 *  peer's own message. `missing` statuses come back as null instead. */
async function get(peers: PeersCapability, peer: string, path: string, missing: number[] = []): Promise<Response | null> {
  const res = await peers.fetch(peer, path);
  if (missing.includes(res.status)) return null;
  if (!res.ok) throw new Error(`peer "${peer}" refused GET ${path} (${res.status}): ${await errorText(res)}`);
  return res;
}

// ── runs ───────────────────────────────────────────────────────────────────

type RunReads = Pick<RunStore, "listRuns" | "getRunSummary" | "getRunEvents">;

/** A peer's runs as the reads a run store gives: the newest `limit` ids of
 *  a workflow (each one's summary kept from that one answer), a run's
 *  summary, its event log — an agent session there a `transcript` link, as
 *  the peer serves it. */
export function peerRuns(peers: PeersCapability, peer: string, limit = 20): RunReads {
  const listed = new Map<string, RunSummary>();
  const run = (name: string, runId: string) => `/workflows/${enc(name)}/runs/${enc(runId)}`;
  return {
    async listRuns(name) {
      const res = await get(peers, peer, `/workflows/${enc(name)}/runs?limit=${limit}`);
      const runs = (await res!.json()) as RunSummary[];
      for (const r of runs) listed.set(`${name}/${r.runId}`, r);
      return runs.map((r) => r.runId);
    },
    async getRunSummary(name, runId) {
      const held = listed.get(`${name}/${runId}`);
      if (held) return held;
      const res = await get(peers, peer, run(name, runId), [404]);
      return res ? ((await res.json()) as RunSummary) : null;
    },
    async getRunEvents(name, runId) {
      const res = await get(peers, peer, `${run(name, runId)}/events`, [404]);
      return res ? ((await res.json()) as RunEvent[]) : [];
    },
  };
}

interface PeerStepList {
  /** Every type in the peer's registry, each with the tier the peer says. */
  core: Array<{ type: string; source?: string; description?: string; sealed?: boolean }>;
  /** The peer's custom steps, as its workspace lists them. */
  workspace: Array<{ type: string; description?: string }>;
}

async function peerSteps(peers: PeersCapability, peer: string): Promise<PeerStepList> {
  const body = (await (await get(peers, peer, "/steps"))!.json()) as Partial<PeerStepList>;
  return { core: body.core ?? [], workspace: body.workspace ?? [] };
}

/** Why this strut's tools may not read `name`'s runs on the peer, or null:
 *  unknown there, or sealed there — a workflow by its active version's
 *  `sealed: true`, a step's own runs (`step:<type>`) by this strut's sealed
 *  namespaces or the peer's listing of the step. */
async function sealedOnPeer(peers: PeersCapability, peer: string, name: string): Promise<string | null> {
  const stepType = stepTypeOfRunKey(name);
  if (stepType) {
    const sealed = isSealedStep(stepType) || (await peerSteps(peers, peer)).core.some((s) => s.type === stepType && s.sealed === true);
    return sealed ? `Step "${stepType}" is sealed (a grader) — its runs on peer "${peer}" are not read from here.` : null;
  }
  const res = await get(peers, peer, `/workflows/${enc(name)}/flow`, [404]);
  if (!res) return `Workflow "${name}" not found on peer "${peer}"`;
  return ((await res.json()) as { sealed?: boolean }).sealed
    ? `Workflow "${name}" is sealed on peer "${peer}" (a grading harness: its run log records what its graders were handed) — its runs are not read from here.`
    : null;
}

/** meta/list-runs on a peer. */
export async function listPeerRuns(peers: PeersCapability, peer: string, name: string, limit = 20) {
  const gate = await sealedOnPeer(peers, peer, name);
  if (gate) return { peer, error: gate };
  return { peer, workflow: name, runs: await listRunSummaries(peerRuns(peers, peer, limit), name, limit) };
}

/** meta/get-run on a peer: the run as the builder's view (run-view.ts). */
export async function readPeerRun(peers: PeersCapability, peer: string, name: string, runId: string, opts: RunViewOptions = {}) {
  const gate = await sealedOnPeer(peers, peer, name);
  if (gate) return { peer, error: gate };
  return { peer, ...(await readRun(peerRuns(peers, peer), name, runId, opts)) };
}

/** meta/search-runs on a peer: each run's log is fetched whole, then matched
 *  here. */
export async function searchPeerRuns(peers: PeersCapability, peer: string, name: string, pattern: string, opts: RunSearchOptions = {}) {
  const gate = await sealedOnPeer(peers, peer, name);
  if (gate) return { peer, error: gate };
  return { peer, ...(await searchRunEvents(peerRuns(peers, peer, opts.runLimit ?? 20), name, pattern, opts)) };
}

// ── steps ──────────────────────────────────────────────────────────────────

/** Where a peer's step comes from. Its listing labels every type, but a
 *  peer whose HOST built the registry labels them all `core`, so only
 *  `custom` is taken from it (and from the peer's own custom steps): the
 *  rest goes by the name, as the tiers are named — a core step has no
 *  namespace, a lib step is `<namespace>/<name>`. */
function tierOf(type: string, list: PeerStepList): "core" | "lib" | "custom" {
  if (list.workspace.some((s) => s.type === type) || list.core.some((s) => s.type === type && s.source === "custom")) return "custom";
  return type.includes("/") ? "lib" : "core";
}

/** meta/list-steps on a peer: the same paths (`steps`, `steps/core`,
 *  `steps/lib`, `steps/lib/<namespace>`, `steps/custom`), from the peer's
 *  one listing. */
export async function listPeerSteps(peers: PeersCapability, peer: string, path = "steps") {
  const parts = path.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  if (parts[0] !== "steps") return { peer, error: `Invalid path "${path}". Paths must start with "steps".` };
  if (parts.length === 1) return { peer, entries: ["core/", "lib/", "custom/"] };

  const list = await peerSteps(peers, peer);
  const of = (tier: "core" | "lib") => list.core.map((s) => s.type).filter((t) => tierOf(t, list) === tier);
  const [, root, ...rest] = parts;

  if (root === "core" && !rest.length) return { peer, entries: of("core") };
  if (root === "lib") {
    const lib = of("lib");
    if (!rest.length) return { peer, entries: [...new Set(lib.map((t) => `${t.split("/")[0]}/`))].sort() };
    const prefix = `${rest.join("/")}/`;
    const under = lib.filter((t) => t.startsWith(prefix)).map((t) => t.slice(prefix.length)).sort();
    return under.length ? { peer, entries: under } : { peer, error: `Path "steps/lib/${rest.join("/")}" not found on peer "${peer}".` };
  }
  if (root === "custom" && !rest.length) {
    const custom = new Map<string, string | undefined>();
    for (const s of list.workspace) custom.set(s.type, s.description);
    for (const s of list.core) if (s.source === "custom" && !custom.has(s.type)) custom.set(s.type, s.description);
    return { peer, entries: [...custom].map(([type, description]) => (description ? `${type}  — ${description}` : type)) };
  }
  return { peer, error: `Unknown path "${path}". Try "steps", "steps/core", "steps/lib", "steps/custom".` };
}

/** meta/get-step on a peer: its description, where it comes from, and its
 *  config as the peer's form lists it (`input`: one entry a field — a peer
 *  serves no JSON Schema, and no output schema); with `source`, its code. */
export async function readPeerStep(peers: PeersCapability, peer: string, type: string, opts: { source?: boolean } = {}) {
  const list = await peerSteps(peers, peer);
  const schema = await get(peers, peer, `/steps/${enc(type)}/schema`, [404]);
  if (!schema) return { peer, error: `Step type "${type}" not found on peer "${peer}"` };
  const description = list.core.find((s) => s.type === type)?.description ?? list.workspace.find((s) => s.type === type)?.description;
  let code: { source?: string | null } | undefined;
  if (opts.source) {
    const res = await get(peers, peer, `/steps/${enc(type)}/source`, [404]);
    code = { source: res ? (((await res.json()) as { source?: string | null }).source ?? null) : null };
  }
  return {
    peer,
    type,
    ...(description ? { description } : {}),
    origin: tierOf(type, list),
    input: ((await schema.json()) as { fields?: unknown }).fields ?? [],
    ...code,
  };
}

// ── the graph ──────────────────────────────────────────────────────────────

/** graph/graph-get on a peer: one node by `ref_id`, or by `node_type` +
 *  `name`, with `children` its table of contents and where it sits — the
 *  peer's own graph/graph-get, run by its `GET /graph/get` under the reader
 *  list it keeps for this credential, so the node comes back as a local one
 *  does, tagged `peer`. A string when it cannot be resolved: what a model
 *  reads as the tool's answer. */
export async function readPeerNode(
  peers: PeersCapability,
  peer: string,
  q: { ref_id?: string; node_type?: string; name?: string; children?: string },
): Promise<({ peer: string; ref_id: string; node_type?: string | null; name?: string | null } & Record<string, unknown>) | string> {
  const query = new URLSearchParams();
  for (const k of ["ref_id", "node_type", "name", "children"] as const) if (q[k]) query.set(k, q[k]!);
  const res = await peers.fetch(peer, `/graph/get?${query}`);
  if (res.status === 501) return `Peer "${peer}" has no graph.`;
  if (res.status === 404) return `Peer "${peer}" does not serve this read: it runs a strut from before GET /graph/get.`;
  if (!res.ok) return `peer "${peer}" refused GET /graph/get (${res.status}): ${await errorText(res)}`;
  const body = (await res.json()) as {
    node?: {
      ref_id: string;
      node_type?: string | null;
      name?: string | null;
      properties?: Record<string, unknown>;
      edges?: Record<string, unknown>;
      children?: Array<{ name?: unknown; description?: unknown }>;
    } & Record<string, unknown>;
    version?: unknown;
    treeVersion?: unknown;
    message?: string;
  };
  if (!body.node) return `${body.message ?? "node not found"} (on peer "${peer}")`;
  const n = body.node;
  let version = typeof body.version === "string" && body.version ? body.version : typeof n["version"] === "string" && n["version"] ? (n["version"] as string) : undefined;
  const treeVersion = typeof body.treeVersion === "string" && body.treeVersion ? body.treeVersion : undefined;
  // Fallback for peers from before `GET /graph/get` returned `version`: compute
  // `conceptVersionOf` when we have the exact children list (or zero children).
  if (!version && n.node_type === "Concept" && typeof n.name === "string" && n.name) {
    const props = (n.properties && typeof n.properties === "object" ? n.properties : {}) as Record<string, unknown>;
    const parentOfCount = Number((n.edges && typeof n.edges === "object" ? (n.edges as Record<string, unknown>)["PARENT_OF"] : 0) ?? 0);
    if (Array.isArray(n.children)) {
      version = conceptVersionOf({
        name: n.name,
        description: typeof props["description"] === "string" ? props["description"] : null,
        docs: typeof props["docs"] === "string" ? props["docs"] : null,
        children: n.children.map((c) => ({
          name: typeof c.name === "string" ? c.name : "",
          description: typeof c.description === "string" ? c.description : null,
        })),
      });
    } else if (!(parentOfCount > 0)) {
      version = conceptVersionOf({
        name: n.name,
        description: typeof props["description"] === "string" ? props["description"] : null,
        docs: typeof props["docs"] === "string" ? props["docs"] : null,
        children: [],
      });
    }
  }
  // The peer's name is ours, after its fields: a node may carry a `peer` of
  // its own, and a read tagged with none would count as a local Concept's.
  const out = { ...n, peer };
  return withAccessedNodes(out, [
    {
      ref_id: n.ref_id,
      ...(n.node_type ? { node_type: n.node_type } : {}),
      ...(n.name ? { name: n.name } : {}),
      peer,
      ...(version ? { version } : {}),
      ...(treeVersion ? { treeVersion } : {}),
    },
  ]);
}

// The gallery's client: the steps the components call, answered from the
// fixtures — so every component draws as it would against a strut, with no
// grant and no run. A launch is remembered by its key, as `run/launch` is.
import type { StrutClient } from "@strut/kit";
import type { GraphNeighbor } from "../lib/graph-steps";
import { FILES, TRANSCRIPT } from "./content";
import { getBatched, neighbors, search } from "./graph";
import { CHILD_EVENTS, CHILD_RUN_ID, EXPLORE_PATH, RUNS, RUN_EVENTS, RUN_ID, WORKFLOW_INFO } from "./runs";
import { REPORT_EVENTS, REPORT_RUN_ID } from "./report";
import { TRACE_EVENTS, TRACE_LIVE_RUN_ID, TRACE_RUN_ID, traceTranscript } from "./trace";
import { COVENANT_SHEET, NDA_FRAMES, NDA_SHEET, NDA_WORKFLOW, SHEET_FILES, covenantSheet, ndaFrame, ndaPlaybook, ndaRun } from "./sheets";
import { MATTER_EVENTS, MATTER_FILES, MATTER_LIVE_EVENTS, MATTER_LIVE_RUN_ID, MATTER_RUN_ID, MATTER_SHEET_DONE, MATTER_WORKFLOW } from "./matter";
import { AGENT_WALK_EVENTS, AGENT_WALK_PATH, AGENT_WALK_RUN_ID, WALK_EVENTS, WALK_JOIN_RUN_ID, WALK_LIVE_RUN_ID, WALK_RUN_ID, agentWalkTranscript, walkNode } from "./walk";
import { BIG_WALK_EVENTS, BIG_WALK_RUN_ID, bigWalkNode } from "./walk-large";
import { LARGE_RUN_EVENTS, LARGE_RUN_ID, largeRunNeighbors, largeRunNode } from "./run-large";
import { provenanceFixture } from "./provenance";
import { PROPOSALS, historyFixture, historyNode } from "./history";

/** The worker's one group of work (the `group` its workflow's reply names): a book. */
const BOOK = "Thinking Fast and Slow · DK";

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `latencyMs`: how long each call takes, so the gallery reads like a real strut (120 ms); a test passes 0. */
/** The gallery's stand-in for a worker package: a real worker page names
 *  its own (`worker:` in app.yaml), and its worker components call
 *  `<package>/<job>`. The gallery's are answered below. */
export const FIXTURE_WORKER = "demo/work";

/** The gallery page names that package, as a built worker page's document
 *  does (`<meta name="strut-worker">`). */
function nameFixtureWorker(): void {
  if (typeof document === "undefined" || document.querySelector('meta[name="strut-worker"]')) return;
  const meta = document.createElement("meta");
  meta.setAttribute("name", "strut-worker");
  meta.setAttribute("content", FIXTURE_WORKER);
  document.head.appendChild(meta);
}

export function createFixtureClient({ latencyMs = 120 }: { latencyMs?: number } = {}): StrutClient {
  nameFixtureWorker();
  const launched = new Map<string, string>();
  let next = 1790000001000;
  // The live run: each read of its log reveals a little more, as a run in
  // flight would have written; read from the start, it starts over.
  let revealed = 0;
  const liveLog = (skip: number) => {
    if (skip === 0) revealed = 12;
    revealed = Math.min(TRACE_EVENTS.length, revealed + 9);
    return TRACE_EVENTS.slice(0, revealed);
  };
  // The NDA review: each read of its matrix finds one more provision written,
  // until the run ends; launching it again starts the matrix over.
  const nda = { runId: "", reads: 0 };
  const ndaDone = () => nda.reads >= NDA_FRAMES;
  const sheet = (c: Record<string, unknown>) => {
    const range = String(c["range"] ?? "");
    if (c["spreadsheet_id"] === COVENANT_SHEET) return covenantSheet(range);
    // The finished matter's matrix: as the review left it.
    if (c["spreadsheet_id"] === MATTER_SHEET_DONE) return /^'?Playbook'?(!|$)/.test(range) ? ndaPlaybook() : ndaFrame(NDA_FRAMES - 1);
    if (c["spreadsheet_id"] !== NDA_SHEET) return `sheets_get_values failed: HTTP 404: Requested entity was not found.`;
    if (/^'?Playbook'?(!|$)/.test(range)) return ndaPlaybook();
    return ndaFrame(Math.min(NDA_FRAMES - 1, nda.reads++));
  };
  // The live matter: one step's end more at each read of its log, so its
  // products come one at a time; its matrix is the NDA sheet, filling in a
  // provision a read, and the run is in flight until both are done.
  let matterRevealed = 0;
  const matterLog = (skip: number) => {
    if (skip === 0) {
      matterRevealed = 3;
      Object.assign(nda, { runId: "", reads: 0 });
    }
    matterRevealed = Math.min(MATTER_LIVE_EVENTS.length, matterRevealed + 2);
    return MATTER_LIVE_EVENTS.slice(0, matterRevealed);
  };
  const matterRun = (runId: string, done: boolean) => ({ runId, workflow: MATTER_WORKFLOW, status: done ? "success" : "running", startedAt: new Date(Number(runId)).toISOString(), actor: "ada-7f3c" });
  // The live walk: three more events at each read — a hop and a half, so a
  // read can land between a hop's candidates and its choice, and the player
  // falls behind and catches up.
  // Joined mid-walk, the first read already holds three hops.
  const walked: Record<string, number> = {};
  const walkLog = (runId: string, skip: number) => {
    if (skip === 0) walked[runId] = runId === WALK_JOIN_RUN_ID ? 5 : 2;
    walked[runId] = Math.min(WALK_EVENTS.length, (walked[runId] ?? 0) + 3);
    return WALK_EVENTS.slice(0, walked[runId]);
  };
  const answer = (type: string, c: Record<string, unknown>): unknown => {
    switch (type) {
      case "run/list":
        return RUNS.filter((r) => r.workflow === c["workflow"]).slice(0, Number(c["limit"] ?? 50));
      case "run/get":
        if (c["runId"] === nda.runId) return ndaRun(nda.runId, ndaDone());
        if (c["runId"] === MATTER_RUN_ID) return matterRun(MATTER_RUN_ID, true);
        if (c["runId"] === MATTER_LIVE_RUN_ID) return matterRun(MATTER_LIVE_RUN_ID, matterRevealed >= MATTER_LIVE_EVENTS.length && ndaDone());
        return RUNS.find((r) => r.runId === c["runId"]) ?? null;
      case "run/events": {
        const skip = Number(c["skip"] ?? 0);
        if (c["runId"] === RUN_ID) return RUN_EVENTS.slice(skip);
        if (c["runId"] === CHILD_RUN_ID) return CHILD_EVENTS.slice(skip);
        if (c["runId"] === REPORT_RUN_ID) return REPORT_EVENTS.slice(skip);
        if (c["runId"] === TRACE_RUN_ID) return TRACE_EVENTS.slice(skip);
        if (c["runId"] === TRACE_LIVE_RUN_ID) return liveLog(skip).slice(skip);
        if (c["runId"] === MATTER_RUN_ID) return MATTER_EVENTS.slice(skip);
        if (c["runId"] === MATTER_LIVE_RUN_ID) return matterLog(skip).slice(skip);
        if (c["runId"] === MATTER_RUN_ID) return MATTER_EVENTS.slice(skip);
        if (c["runId"] === MATTER_LIVE_RUN_ID) return matterLog(skip).slice(skip);
        if (c["runId"] === WALK_RUN_ID) return WALK_EVENTS.slice(skip);
        if (c["runId"] === WALK_LIVE_RUN_ID || c["runId"] === WALK_JOIN_RUN_ID) return walkLog(String(c["runId"]), skip).slice(skip);
        if (c["runId"] === AGENT_WALK_RUN_ID) return AGENT_WALK_EVENTS.slice(skip);
        if (c["runId"] === BIG_WALK_RUN_ID) return BIG_WALK_EVENTS.slice(skip);
        if (c["runId"] === LARGE_RUN_ID) return LARGE_RUN_EVENTS.slice(skip);
        throw new Error(`no run ${String(c["runId"])}`);
      }
      case "run/workflow":
        return WORKFLOW_INFO;
      case "run/launch": {
        const key = typeof c["key"] === "string" ? c["key"] : undefined;
        const existing = key ? launched.get(key) : undefined;
        if (existing) return { runId: existing, existing: true };
        const runId = String(next++);
        if (key) launched.set(key, runId);
        if (c["workflow"] === NDA_WORKFLOW) Object.assign(nda, { runId, reads: 0 });
        return { runId };
      }
      case "run/cancel":
        return { ok: true };
      case "run/files":
        if (c["runId"] === MATTER_RUN_ID || c["runId"] === MATTER_LIVE_RUN_ID) return MATTER_FILES[String(c["path"])] ?? null;
        return FILES[String(c["path"])] ?? SHEET_FILES[String(c["path"])] ?? null;
      case "run/transcript": {
        if (c["runId"] === RUN_ID && c["path"] === EXPLORE_PATH) return { path: EXPLORE_PATH, messages: TRANSCRIPT };
        if (c["runId"] === AGENT_WALK_RUN_ID && c["path"] === AGENT_WALK_PATH) return { path: AGENT_WALK_PATH, messages: agentWalkTranscript() };
        const live = c["runId"] === TRACE_LIVE_RUN_ID;
        const messages = c["runId"] === TRACE_RUN_ID || live ? traceTranscript(String(c["path"]), live ? TRACE_EVENTS.slice(0, revealed) : undefined) : undefined;
        if (messages) return { path: c["path"], messages };
        throw new Error(`No transcript at "${String(c["path"])}" in run "${String(c["runId"])}"`);
      }
      case "run/provenance":
        return provenanceFixture(c);
      case "history/read":
        return historyFixture(c);
      // A worker's dashboard: the work, what they earned, their level, and the
      // exchange rate a pay pill, a balance and their XP show fiat from.
      case `${FIXTURE_WORKER}/me`:
        return {
          actor: "ada-7f3c",
          status: "active",
          types: [
            { name: "label-photo", title: "Label photos", app: "demo/work/tasks", payMsat: 50_000, qualifying: false, standing: false, waiting: 4 },
            { name: "spam-check", title: "Spam check", app: "demo/work/tasks", payMsat: 5_000, qualifying: false, standing: true },
            // Drawn by another app: its groups open there.
            { name: "page-photo", title: "Scan book", app: "book-scanner", payMsat: 50_000, payUnit: "page", qualifying: false, standing: true },
          ],
          balance: { heldMsat: 120_000, withdrawableMsat: 1_850_000, totalMsat: 1_970_000, nextReleaseAt: 1790000000000 + 3_600_000 },
          pendingMsat: 30_000,
          xp: { sats: 1_970, level: 2, fromSats: 1_000, toSats: 2_500 },
          rate: { perBtc: { USD: 60_000, EUR: 55_000 }, at: new Date(1790000000000).toISOString(), source: "fixture" },
        };
      case `${FIXTURE_WORKER}/history`:
        // One group's answers: one the run sent back with its reply, one a
        // person sent back, one OK'd.
        if (c["group"] === BOOK)
          return {
            items: [
              { lease: "g3", type: "page-photo", ask: "Photo of the next page.", taken: 1789999500000, closed: 1789999510000, status: "submitted", group: BOOK, review: { verdict: "rejected", why: "retake needed: not_a_page", at: 1789999520000, byRun: true }, reply: { show: { title: { en: "Check", es: "Revisar" }, ask: { en: "Cover – not a book page, retake it", es: "Portada – no es una página de libro, repítela" } }, at: 1789999520000 } },
              { lease: "g2", type: "page-photo", ask: "Photo of the next page.", taken: 1789999400000, closed: 1789999410000, status: "submitted", group: BOOK, review: { verdict: "rejected", why: "The bottom of the page is cut off.", at: 1789999900000 }, reply: { show: { title: "OK", ask: { en: "Page 2 – pending review", es: "Página 2 – pendiente de revisión" } }, at: 1789999420000 } },
              { lease: "g1", type: "page-photo", ask: "Photo of the next page.", taken: 1789999300000, closed: 1789999310000, status: "submitted", group: BOOK, earned: { msat: 50_000, releases: 1789999900000 }, review: { verdict: "ok", at: 1789999900000 }, reply: { show: { title: "OK", ask: { en: "Page 1 – pending review", es: "Página 1 – pendiente de revisión" } }, at: 1789999320000 } },
            ],
          };
        return {
          ...(c["groups"] ? { groups: [{ group: BOOK, type: "page-photo", tasks: 3, answers: 3, ok: 1, rejected: 2, unreviewed: 0, first: 1789999300000, last: 1789999510000, status: "open" }] } : {}),
          items: [
            { lease: "h1", type: "label-photo", ask: "Photograph a nutrition label", taken: 1789999000000, closed: 1789999100000, status: "submitted", earned: { msat: 50_000, releases: 1790003600000 } },
            { lease: "h2", type: "spam-check", ask: "Is this post spam?", taken: 1789998000000, closed: 1789998030000, status: "submitted", pending: { msat: 5_000 } },
            // Every other way an answer can stand: in hand, sent back by its run
            // (a code for why, its reply a message, a raw field and a photo),
            // sent back by a person, paid, taken back, not yet judged, practice
            // and a missed check.
            { lease: "h0", type: "label-photo", ask: "Photograph a nutrition label", taken: 1789999950000, status: "open" },
            { lease: "h3", type: "page-photo", ask: "Photo of the next page.", taken: 1789998500000, closed: 1789998510000, status: "submitted", review: { verdict: "rejected", why: "retake needed: not_a_page", at: 1789998520000 }, reply: { show: { ask: "Page / Página 2 - not a book page, retake it / no es una página de libro, repítela", flag: "not_a_page" }, files: [{ path: "thumb.jpg", name: "thumb.jpg", mediaType: "image/svg+xml" }], at: 1789998520000 } },
            { lease: "h4", type: "label-photo", ask: "Photograph a nutrition label", taken: 1789997000000, closed: 1789997050000, status: "submitted", review: { verdict: "rejected", why: "The label is blurry, take it closer.", at: 1789997900000 } },
            { lease: "h5", type: "label-photo", ask: "Photograph a nutrition label", taken: 1789990000000, closed: 1789990060000, status: "submitted", earned: { msat: 50_000, releases: 1789995000000 } },
            { lease: "h6", type: "label-photo", ask: "Photograph a nutrition label", taken: 1789980000000, closed: 1789980060000, status: "submitted", earned: { msat: 50_000, releases: 1789985000000, takenBack: true } },
            { lease: "h7", type: "spam-check", ask: "Is this post spam?", taken: 1789970000000, closed: 1789970030000, status: "submitted" },
            { lease: "h8", type: "spam-check", ask: "Is this post spam?", taken: 1789960000000, closed: 1789960030000, status: "submitted", feedback: { kind: "practice", passed: false, expected: { spam: true }, explain: "It sells pills with a link: that is spam." } },
            { lease: "h9", type: "spam-check", ask: "Is this post spam?", taken: 1789950000000, closed: 1789950030000, status: "submitted", feedback: { kind: "check", passed: false, note: "Look for links to shops." } },
          ],
        };
      case `${FIXTURE_WORKER}/file`:
        // A reply's photo: a page-shaped picture.
        return { path: String(c["path"]), mediaType: "image/svg+xml", bytes: 0, base64: btoa('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="400"><rect width="300" height="400" fill="#c9b79c"/><rect x="80" y="70" width="140" height="260" fill="#f4f1ea"/><rect x="100" y="110" width="100" height="40" fill="#222"/></svg>') };
      case "proposal/get": {
        const p = PROPOSALS[String(c["id"])];
        if (!p) throw new Error(`No proposal "${String(c["id"])}"`);
        return p.record;
      }
      case "graph/graph-get-batched": {
        const found = getBatched((c["ref_ids"] as string[]) ?? []);
        const nodes = found.nodes.map((n) => ("error" in n ? (walkNode(n.ref_id) ?? bigWalkNode(n.ref_id) ?? largeRunNode(n.ref_id) ?? historyNode(n.ref_id) ?? n) : n));
        return { ...found, nodes, returned: nodes.filter((n) => !("error" in n)).length };
      }
      case "graph/graph-neighbors":
        return largeRunNeighbors(String(c["ref_id"]), c["edge_type"] as string[] | undefined) ?? neighbors(String(c["ref_id"]), c["edge_type"] as string[] | undefined);
      case "graph/graph-edges":
        return fixtureEdges(c, (ref, types) => largeRunNeighbors(ref, types) ?? neighbors(ref, types));
      case "sheets/get-values":
        return sheet(c);
      case "graph/graph-search":
        return search(String(c["q"] ?? ""), c["type"] as string | undefined, Number(c["limit"] ?? 10));
      default:
        throw new Error(`"${type}" is not in the gallery's fixtures`);
    }
  };
  return {
    // The worker pieces draw as a worker page's: a kind another app draws opens there.
    app: { name: "demo/work/tasks", version: "fixture" },
    async run<T>(type: string, config: Record<string, unknown> = {}): Promise<T> {
      if (latencyMs > 0) await pause(latencyMs);
      return answer(type, config) as T;
    },
  };
}

/** graph/graph-edges over the fixtures' neighbours: the edges within the set, then the lineage climbed, as the step answers. */
function fixtureEdges(c: Record<string, unknown>, near: (ref: string, edgeTypes?: string[]) => GraphNeighbor[]) {
  const ids = (c["ref_ids"] as string[] | undefined) ?? [];
  const within = new Set([...ids, ...((c["among"] as string[] | undefined) ?? [])]);
  const edges = new Map<string, { source: string; target: string; edge_type: string }>();
  const add = (e: { source: string; target: string; edge_type: string }) => edges.set(`${e.source}|${e.edge_type}|${e.target}`, e);
  for (const id of ids) {
    for (const n of near(id)) {
      if (!within.has(n.ref_id) || n.ref_id === id) continue;
      add(n.direction === "forward" ? { source: id, target: n.ref_id, edge_type: n.edge_type } : { source: n.ref_id, target: id, edge_type: n.edge_type });
    }
  }
  const ancestors: Array<{ ref_id: string; node_type: string; name: string }> = [];
  const lineage = typeof c["lineage"] === "string" ? c["lineage"] : null;
  if (lineage) {
    const known = new Set(within);
    let level = ids;
    for (let d = 0; d < (Number(c["depth"]) || 10) && level.length; d++) {
      const next: string[] = [];
      for (const id of level) {
        for (const n of near(id, [lineage])) {
          if (n.direction !== "reverse") continue;
          add({ source: n.ref_id, target: id, edge_type: lineage });
          if (known.has(n.ref_id)) continue;
          known.add(n.ref_id);
          ancestors.push({ ref_id: n.ref_id, node_type: n.node_type, name: n.name });
          next.push(n.ref_id);
        }
      }
      level = next;
    }
  }
  return { edges: [...edges.values()], ancestors, truncated: false };
}

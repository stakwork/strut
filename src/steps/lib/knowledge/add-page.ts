import type { StrutCapabilities } from "../../../capabilities.js";
import { defineStep, type CardField, type ProposalDescription, type StepContext } from "../../../core.js";
import createTriplet from "../graph/create-triplet.js";
import { describeNodes, namesOf } from "../graph/_shared.js";
import { graphFor } from "../../../graph/scope.js";
import { aboutField, aboutInput, aboutRefused, withAbout } from "./_about.js";
import { requireTree, stampRefused } from "./_shared.js";

/**
 * The way to ADD a page to the Concept tree — the dream's, which tends it,
 * and since 2026-11-25 the person's assistant's and a job's, each as a
 * proposal the person accepts: `graph/create-triplet`
 * (the same input, so a person reviewing the tree sees the same page under
 * its parent), with the rule for a page whose text comes from git
 * (plans/concept-evals.md item e, src/concept-sources.ts). A new page is
 * ordinary, whatever its parent. But a triplet that names an existing page
 * inline is merged onto it, and one that links an existing page under a
 * parent changes that page's parents: on a page from git, either is refused
 * here, and the answer says to change it with `knowledge/edit-page`, which
 * holds the rule. On a Concept branch every page is ordinary.
 *
 * A page and nothing else (2026-12-03): both ends a Concept, the link
 * PARENT_OF. The triplet's input would take any node and any link, so a
 * call for an `Airport` made one hanging under a page, its card a bare
 * link; such a call is refused before it is proposed, and the answer says
 * other nodes go in through a workflow's graph/* steps. The records a page
 * is about are named in `about` (_about.ts), and nothing else is linked.
 */
type Cfg = Parameters<typeof createTriplet.run>[0] & { about?: string[] };
const isConcept = (t: unknown) => typeof t === "string" && t.trim().toLowerCase() === "concept";

/** The refusal for a call that is not a page under a page, or undefined.
 *  A node given by ref_id is read for its type, as this caller reads the
 *  graph; one it cannot read is left to the triplet's own answer. */
async function notAPage(cfg: Cfg, ctx: StepContext<StrutCapabilities>): Promise<Record<string, unknown> | undefined> {
  const edge = String(cfg.edge_type ?? "").toUpperCase().replace(/ /g, "_");
  const wired = ctx.services?.graph;
  const read = wired && (cfg.source_ref_id || cfg.target_ref_id) ? await describeNodes(graphFor(wired, ctx), [cfg.source_ref_id, cfg.target_ref_id]) : [];
  const typeOf = (ref: string | undefined, type: string | undefined) => (ref ? read.find((n) => n.ref_id === ref)?.node_type : type);
  const ends: Array<[string, string | undefined]> = [
    ["parent", typeOf(cfg.source_ref_id, cfg.source_type)],
    ["page", typeOf(cfg.target_ref_id, cfg.target_type)],
  ];
  const wrong = ends.find(([, t]) => t !== undefined && !isConcept(t));
  if (edge === "PARENT_OF" && !wrong) return undefined;
  const what = wrong ? `the ${wrong[0]}'s type is ${wrong[1]}` : `the link is ${edge || "missing"}`;
  return {
    status: "refused",
    note: `Nothing written: knowledge_add_page adds a Concept under a Concept by PARENT_OF, and ${what}. Other nodes and links go in through a workflow's graph/* steps.`,
  };
}

const stamped = (cfg: Cfg) => stampRefused([cfg.source_data, cfg.target_data].flatMap((d) => Object.keys(d ?? {})));

/** The refusal for a triplet that would change a page from git, or undefined. */
async function touchesGit(cfg: Cfg, ctx: StepContext<StrutCapabilities>): Promise<Record<string, unknown> | undefined> {
  const sources = ctx.services?.conceptSources;
  if (ctx.branch || !sources) return undefined;
  const named = [cfg.source_data, cfg.target_data]
    .map((d, i) => (d && isConcept(i === 0 ? cfg.source_type : cfg.target_type) && typeof d["name"] === "string" ? (d["name"] as string) : undefined))
    .filter((n): n is string => !!n);
  const hit = (await sources.fromGit(named)).values().next().value ?? (cfg.target_ref_id ? await sources.fromGitByRef(cfg.target_ref_id) : null);
  if (!hit) return undefined;
  return {
    status: "refused",
    page: hit.name,
    note: `Nothing written: the text of ${hit.name} comes from git (${hit.set}${hit.file}), and this call would change it. Add a Concept under a NEW name, or change ${hit.name} with knowledge_edit_page, which says what happens to the change.`,
  };
}

/** The person's CARD for a new page: its name, the page it goes under and
 *  what it says, where `graph/create-triplet`'s own card shows the link
 *  alone (`Job -PARENT_OF-> Release Notes`), in the graph's words. Any
 *  other triplet (an existing page put under a parent) keeps that card. */
async function describePage(cfg: Cfg, ctx: StepContext<StrutCapabilities>): Promise<ProposalDescription | undefined> {
  const data = cfg.target_data as Record<string, unknown> | undefined;
  const name = typeof data?.["name"] === "string" ? data["name"].trim() : "";
  if (!name || !isConcept(cfg.target_type) || String(cfg.edge_type ?? "").toUpperCase().replace(/ /g, "_") !== "PARENT_OF") {
    const card = await createTriplet.describe?.(cfg, ctx);
    return card && cfg.about?.length ? { ...card, fields: [...(card.fields ?? []), ...(await aboutField(cfg.about, ctx))] } : card;
  }
  const parent = (cfg.source_ref_id ? (await namesOf(ctx, [cfg.source_ref_id])).get(cfg.source_ref_id) : undefined) ?? (cfg.source_data as Record<string, unknown> | undefined)?.["name"];
  const text = (k: string) => (typeof data?.[k] === "string" && (data[k] as string).trim() ? (data[k] as string).trim() : undefined);
  // Its description is the line under the title; the rest is under Details.
  const fields: CardField[] = [];
  if (typeof parent === "string" && parent) fields.push({ label: "Under", value: parent });
  if (text("docs")) fields.push({ label: "Text", value: text("docs")! });
  fields.push(...(await aboutField(cfg.about, ctx)));
  return {
    title: `Add Concept: ${name}`,
    ...(text("description") ? { summary: text("description")! } : {}),
    fields,
    editable: [
      { key: "name", label: "Name", value: name, required: true },
      { key: "description", label: "Description", value: text("description") ?? "" },
      { key: "docs", label: "Text", value: text("docs") ?? "", kind: "multiline" },
    ],
  };
}

export default defineStep({
  type: "knowledge/add-page",
  effect: "write",
  sealed: true,
  description:
    "Add ONE new Concept to the tree, under its parent: source_ref_id the parent's (as knowledge_page or graph_graph_get gave it), edge_type PARENT_OF, target_type Concept, target_data { name, description, docs }. " +
    "A new Concept is yours whatever its parent. A call that would change a Concept whose text comes from git (naming it, or moving it under another parent) is refused: change such a Concept with knowledge_edit_page. " +
    "Concepts only: a node of another type, or another link, is refused; `about` links the Concept to the records it is about.",
  input: createTriplet.input.extend({ about: aboutInput }),
  output: createTriplet.output,
  describe: describePage,
  applyEdits(cfg, _ctx, edits) {
    const data = (cfg.target_data as Record<string, unknown> | undefined) ?? {};
    return {
      ...cfg,
      target_data: {
        ...data,
        name: (edits["name"] ?? "").trim(),
        description: (edits["description"] ?? "").trim(),
        docs: (edits["docs"] ?? "").trim(),
      },
    };
  },
  async answerGated(cfg, ctx: StepContext<StrutCapabilities>) {
    requireTree(ctx, "knowledge/add-page");
    return stamped(cfg) ?? (await notAPage(cfg, ctx)) ?? (await touchesGit(cfg, ctx)) ?? aboutRefused(cfg.about, cfg.target_ref_id, ctx);
  },
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    requireTree(ctx, "knowledge/add-page");
    const no = stamped(cfg) ?? (await notAPage(cfg, ctx)) ?? (await touchesGit(cfg, ctx));
    if (no) return no;
    const out = await createTriplet.run(cfg, ctx);
    return withAbout(out, (out as { target_ref_id?: string } | undefined)?.target_ref_id, cfg.about, ctx);
  },
});

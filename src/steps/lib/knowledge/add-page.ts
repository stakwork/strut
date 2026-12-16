import type { StrutCapabilities } from "../../../capabilities.js";
import { defineStep, type CardField, type ProposalDescription, type StepContext } from "../../../core.js";
import createTriplet from "../graph/create-triplet.js";
import { describeNodes, namesOf } from "../graph/_shared.js";
import { composeNodeKey } from "../../../graph/node-writer.js";
import { graphFor } from "../../../graph/scope.js";
import { requireTree } from "./_shared.js";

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
 * other nodes go in through a workflow's graph/* steps.
 */
type Cfg = Parameters<typeof createTriplet.run>[0];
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

const ownerOf = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** Ownership inheritance and key-collision guard for personal work Concept
 *  subtrees:
 *  (a) a child Concept added under a parent carrying `owner_actor` inherits
 *      `owner_actor = parent.owner_actor`;
 *  (b) an inline Concept whose `concept-name` key collides with an existing
 *      Concept of a different `owner_actor` (or a shared Concept) is refused
 *      with a disambiguation prompt rather than merged;
 *  (c) linking an existing `target_ref_id` with a mismatched `owner_actor`
 *      is refused. */
async function checkOwnership(
  cfg: Cfg,
  ctx: StepContext<StrutCapabilities>,
): Promise<{ refusal?: Record<string, unknown>; ownerActor: string | null }> {
  const wired = ctx.services?.graph;
  if (!wired) return { ownerActor: null };
  const g = graphFor(wired, ctx);

  const findByName = async (name: string) => {
    if (typeof g.reader?.getNodeByKey !== "function") return null;
    const schema = (await g.schemas?.schema?.("Concept").catch(() => null)) ?? { type: "Concept", key_spec: "concept-name" };
    return g.reader.getNodeByKey("Concept", composeNodeKey(schema, { name }), cfg.namespace).catch(() => null);
  };

  let parentOwner: string | null = null;
  if (cfg.source_ref_id && typeof g.reader?.getNode === "function") {
    const parent = await g.reader.getNode(cfg.source_ref_id).catch(() => null);
    parentOwner = ownerOf(parent?.properties?.["owner_actor"]);
  } else if (cfg.source_data) {
    const src = cfg.source_data as Record<string, unknown>;
    parentOwner = ownerOf(src["owner_actor"]);
    if (!parentOwner && typeof src["name"] === "string" && src["name"].trim()) {
      const existingParent = await findByName(src["name"].trim());
      parentOwner = ownerOf(existingParent?.properties?.["owner_actor"]);
    }
  }

  if (cfg.target_data && "owner_actor" in cfg.target_data) {
    const requestedOwner = ownerOf((cfg.target_data as Record<string, unknown>)["owner_actor"]);
    if (parentOwner && requestedOwner !== null && requestedOwner !== parentOwner) {
      return {
        ownerActor: parentOwner,
        refusal: {
          status: "refused",
          note: `Nothing written: cannot set owner_actor to "${requestedOwner}" under a Concept owned by "${parentOwner}".`,
        },
      };
    }
    if (!parentOwner && requestedOwner !== null) {
      return {
        ownerActor: null,
        refusal: {
          status: "refused",
          note: `Nothing written: cannot set owner_actor on a Concept under a shared parent Concept.`,
        },
      };
    }
  }

  if (cfg.target_ref_id && typeof g.reader?.getNode === "function") {
    const target = await g.reader.getNode(cfg.target_ref_id).catch(() => null);
    if (target) {
      const targetOwner = ownerOf(target.properties?.["owner_actor"]);
      if (targetOwner !== parentOwner) {
        const label = target.name ?? cfg.target_ref_id;
        const note = parentOwner
          ? `Nothing written: cannot link existing Concept "${label}" (${targetOwner ? `owned by "${targetOwner}"` : "shared, no owner_actor"}) under a Concept owned by "${parentOwner}". Create a new Concept with a disambiguated name (e.g. "<Display Name> · <Topic>") instead.`
          : `Nothing written: cannot link employee-owned Concept "${label}" (owned by "${targetOwner}") under a shared Concept.`;
        return { ownerActor: parentOwner, refusal: { status: "refused", note } };
      }
    }
  }

  if (cfg.target_data && typeof (cfg.target_data as Record<string, unknown>)["name"] === "string") {
    const targetName = ((cfg.target_data as Record<string, unknown>)["name"] as string).trim();
    if (targetName) {
      const existing = await findByName(targetName);
      if (existing) {
        const existingOwner = ownerOf(existing.properties?.["owner_actor"]);
        if (existingOwner !== parentOwner) {
          const label = existing.name ?? targetName;
          const note = parentOwner
            ? `Nothing written: a Concept named "${label}" already exists as ${existingOwner ? `a Concept owned by "${existingOwner}"` : "a shared Concept"}. Choose a disambiguated name (e.g. "<Display Name> · ${targetName}") so personal work memory does not merge across employees or into shared Concepts.`
            : `Nothing written: a Concept named "${label}" already exists as an employee-owned Concept (owned by "${existingOwner}"). Choose a different name so shared Concepts do not merge into an employee's work tree.`;
          return { ownerActor: parentOwner, refusal: { status: "refused", note } };
        }
      }
    }
  }

  return { ownerActor: parentOwner };
}

/** The person's CARD for a new page: its name, the page it goes under and
 *  what it says, where `graph/create-triplet`'s own card shows the link
 *  alone (`Job -PARENT_OF-> Release Notes`), in the graph's words. Any
 *  other triplet (an existing page put under a parent) keeps that card. */
async function describePage(cfg: Cfg, ctx: StepContext<StrutCapabilities>): Promise<ProposalDescription | undefined> {
  const data = cfg.target_data as Record<string, unknown> | undefined;
  const name = typeof data?.["name"] === "string" ? data["name"].trim() : "";
  if (!name || !isConcept(cfg.target_type) || String(cfg.edge_type ?? "").toUpperCase().replace(/ /g, "_") !== "PARENT_OF") return createTriplet.describe?.(cfg, ctx);
  const parent = (cfg.source_ref_id ? (await namesOf(ctx, [cfg.source_ref_id])).get(cfg.source_ref_id) : undefined) ?? (cfg.source_data as Record<string, unknown> | undefined)?.["name"];
  const text = (k: string) => (typeof data?.[k] === "string" && (data[k] as string).trim() ? (data[k] as string).trim() : undefined);
  // Its description is the line under the title; the rest is under Details.
  const fields: CardField[] = [];
  if (typeof parent === "string" && parent) fields.push({ label: "Under", value: parent });
  if (text("docs")) fields.push({ label: "Text", value: text("docs")! });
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
    "Concepts only: a node of another type, or another link, is refused.",
  input: createTriplet.input,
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
    return (await notAPage(cfg, ctx)) ?? (await touchesGit(cfg, ctx)) ?? (await checkOwnership(cfg, ctx)).refusal;
  },
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    requireTree(ctx, "knowledge/add-page");
    const early = (await notAPage(cfg, ctx)) ?? (await touchesGit(cfg, ctx));
    if (early) return early;
    const ownership = await checkOwnership(cfg, ctx);
    if (ownership.refusal) return ownership.refusal;
    const nextCfg =
      ownership.ownerActor && cfg.target_data
        ? { ...cfg, target_data: { ...cfg.target_data, owner_actor: ownership.ownerActor } }
        : cfg;
    return createTriplet.run(nextCfg, ctx);
  },
});

import type { StrutCapabilities } from "../../../capabilities.js";
import { defineStep, withAccessedNodes, workflowOf, type CardField, type EditableField, type StepContext } from "../../../core.js";
import { applyTextEdits } from "../../../graph/text-edits.js";
import { formatDiff } from "../../../proposal-card.js";
import { stepFailed } from "../../../public-call.js";
import { CONCEPT_TYPE } from "../../../graph/seed-types.js";
import { describeNodes, graphCtx } from "../graph/_shared.js";
import editNode from "../graph/edit-node.js";
import { aboutField, aboutInput, aboutRefused, withAbout } from "./_about.js";
import { requireTree, stampRefused } from "./_shared.js";

type Cfg = Parameters<typeof editNode.run>[0] & { about?: string[] };

/** A call that changes nothing on the page and only says what it is about. */
const onlyLinks = (cfg: Cfg) => !!cfg.about?.length && !cfg.edits?.length && !Object.keys(cfg.node_data ?? {}).length && !cfg.properties_to_be_deleted?.length;

const stamped = (cfg: Cfg) => stampRefused([...Object.keys(cfg.node_data ?? {}), ...(cfg.properties_to_be_deleted ?? []), ...(cfg.edits ?? []).map((e) => e.property)]);

/** Why nothing is written, whatever the call: it names what is no Concept (a
 *  record the dream was handed keeps its own words), or it is a dream's and
 *  would leave a page without its text. A dream's run is one that was handed
 *  records (`dream/changes`), as `about` tells it (_about.ts); the assistant's
 *  and a job's call is a card a person reads first. */
async function refused(cfg: Cfg, ctx: StepContext<StrutCapabilities>): Promise<Record<string, unknown> | string | undefined> {
  const node = await (await graphCtx(ctx)).reader.getNode(cfg.ref_id).catch(() => null);
  if (node?.node_type !== CONCEPT_TYPE) return `knowledge/edit-page: ${cfg.ref_id} is not a Concept`;
  const now = node.properties;
  let edited: Record<string, unknown> = {};
  try {
    edited = applyTextEdits(now, cfg.edits ?? []);
  } catch {
    // graph/edit-node says what is wrong with them
  }
  const then: Record<string, unknown> = { ...now, ...edited, ...cfg.node_data, ...Object.fromEntries((cfg.properties_to_be_deleted ?? []).map((k) => [k, undefined])) };
  const lost = ["docs", "description"].filter((k) => str(now[k]).trim() && !str(then[k]).trim());
  const { workflow, runId } = ctx.proposal?.by ?? { workflow: workflowOf(ctx), runId: ctx.runId };
  if (!lost.length || !(await ctx.services.knowledge?.handed(workflow, runId))) return undefined;
  return { status: "refused", note: `Nothing written: this would leave ${node.name ?? cfg.ref_id} with no ${lost.join(" and no ")}, and a dream deletes nothing. Change what it says instead.` };
}

/** Why a call that only links writes nothing, or undefined: a page from git
 *  is not this server's to say more about. */
async function linksRefused(cfg: Cfg, ctx: StepContext<StrutCapabilities>): Promise<Record<string, unknown> | undefined> {
  const source = ctx.branch ? null : await ctx.services.conceptSources?.fromGitByRef(cfg.ref_id);
  if (!source) return undefined;
  return { status: "skipped", page: source.name, note: `Nothing linked: ${source.name} comes from git (${source.set}${source.file}). Link a Concept made here instead.` };
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

/**
 * The way to CHANGE a page of the Concept tree — the dream's, which tends
 * it, and since 2026-11-25 the person's assistant's and a job's, each as a
 * proposal the person accepts (orchestrator.yaml, job.yaml): `graph/edit-node`
 * itself (the same input, so a person reviewing the tree sees the same
 * change), sealed and refused to a caller that may not read the tree. The
 * rules for a Concept page (`edits`, never the whole docs again; a page from
 * git becomes a proposal or is skipped) are `graph/edit-node`'s, so every
 * writer follows them (graph/_concept-page.ts).
 */
export default defineStep({
  type: "knowledge/edit-page",
  effect: "write",
  // Sealed: only a workflow strut ships holds it (the dream, the assistant, a job), never one an agent wrote, and never meta/run-step (src/sealed.ts).
  sealed: true,
  description:
    "Change ONE Concept of the tree, by its ref_id (as knowledge_page or graph_graph_get gave it). Change its docs with `edits`: each quotes the text as it is (`old`, found exactly once) and what it becomes (`new`), so the rest of the Concept stays as it was; " +
    "a Concept that already has docs refuses new docs in node_data. `node_data: { description }` is its one line; `properties_to_be_deleted` removes an attribute; `about` links it to the records it is about, alone or beside a change. " +
    "A Concept whose text comes from git (one strut or a package ships) is never changed here: where this strut can write its file, the change becomes a proposal a person accepts (`status: pending`), " +
    "otherwise it is skipped (`status: skipped`); either way the answer's `note` says so, and so should you (in the lesson's change, when you are writing one).",
  input: editNode.input.extend({ about: aboutInput }),
  output: editNode.output,
  // The same card as graph/edit-node's (a person reviewing the tree sees the
  // same change), in a Concept's words: "Edit Concept: <name>", its text's change.
  async describe(cfg, ctx: StepContext<StrutCapabilities>) {
    const card = await editNode.describe?.(cfg, ctx);
    if (!card) return card;
    let editable: EditableField[] | undefined;
    let docsDiff: string | undefined;
    try {
      const node = ctx.services?.graph ? await (await graphCtx(ctx)).reader.getNode(cfg.ref_id) : null;
      if (node) {
        const props = node.properties ?? {};
        const baseDocs = str(props["docs"]);
        const edited = cfg.edits?.length ? applyTextEdits({ ...props, docs: baseDocs }, cfg.edits) : {};
        if (edited["docs"] !== undefined) {
          const d = formatDiff(baseDocs, edited["docs"]);
          if (d) docsDiff = d;
        }
        editable = [
          { key: "name", label: "Name", value: typeof cfg.node_data?.["name"] === "string" ? cfg.node_data["name"] : (node.name ?? str(props["name"])), required: true },
          { key: "description", label: "Description", value: typeof cfg.node_data?.["description"] === "string" ? cfg.node_data["description"] : str(props["description"]) },
          { key: "docs", label: "Text", value: typeof cfg.node_data?.["docs"] === "string" ? cfg.node_data["docs"] : (edited["docs"] ?? baseDocs), kind: "multiline" },
        ];
      }
    } catch {
      // leave editable off if the current Concept cannot be read or edits don't apply
    }
    let fields: CardField[] | undefined = card.fields;
    if (fields) {
      if (docsDiff) {
        let inserted = false;
        fields = fields.flatMap((f) => {
          if (f.label !== "Change docs") return [f];
          if (inserted) return [];
          inserted = true;
          return [{ label: "Change text", value: docsDiff!, kind: "diff" as const }];
        });
      } else {
        fields = fields.map((f) => (f.label === "Change docs" ? { ...f, label: "Change text" } : f));
      }
    }
    const about = await aboutField(cfg.about, ctx);
    if (about.length) fields = [...(fields ?? []), ...about];
    return {
      ...card,
      ...(card.title ? { title: card.title.replace(/^Edit node /, "Edit Concept: ") } : {}),
      ...(card.summary ? { summary: card.summary.replace(/\bdocs\b/, "text") } : {}),
      ...(fields ? { fields } : {}),
      ...(editable ? { editable } : {}),
    };
  },
  async applyEdits(cfg, ctx: StepContext<StrutCapabilities>, edits) {
    const b = await graphCtx(ctx);
    const node = await b.reader.getNode(cfg.ref_id);
    if (!node) throw new Error(`Concept "${cfg.ref_id}" was not found.`);
    const props = node.properties ?? {};
    const baseName = node.name ?? str(props["name"]);
    const baseDesc = str(props["description"]);
    const baseDocs = str(props["docs"]);
    // Stale-overwrite guard: if the original proposal's hunks no longer match
    // the live Concept, refuse before applying edited text on top of it.
    if (cfg.edits?.length) applyTextEdits({ ...props, docs: baseDocs }, cfg.edits);

    const name = (edits["name"] ?? baseName).trim();
    const description = (edits["description"] ?? baseDesc).trim();
    const docs = (edits["docs"] ?? baseDocs).trim();
    const nodeData: Record<string, unknown> = { ...(cfg.node_data ?? {}) };
    delete nodeData["docs"];
    if (name !== baseName) nodeData["name"] = name;
    else delete nodeData["name"];
    if (description !== baseDesc) nodeData["description"] = description;
    else delete nodeData["description"];

    const nextEdits: Array<{ property?: string; old: string; new: string }> = [];
    if (baseDocs.trim()) {
      if (docs !== baseDocs) nextEdits.push({ property: "docs", old: baseDocs, new: docs });
    } else if (docs) {
      nodeData["docs"] = docs;
    }
    if (!Object.keys(nodeData).length && !nextEdits.length && !cfg.properties_to_be_deleted?.length && !cfg.about?.length) {
      throw new Error("No changes to save — edit at least one field or cancel.");
    }
    return { ...cfg, node_data: nodeData, edits: nextEdits };
  },
  async answerGated(cfg, ctx: StepContext<StrutCapabilities>) {
    requireTree(ctx, "knowledge/edit-page");
    return stamped(cfg) ?? (await refused(cfg, ctx)) ?? (await (onlyLinks(cfg) ? linksRefused(cfg, ctx) : editNode.answerGated!(cfg, ctx))) ?? aboutRefused(cfg.about, cfg.ref_id, ctx);
  },
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    requireTree(ctx, "knowledge/edit-page");
    const forged = stamped(cfg);
    if (forged) return forged;
    const not = await refused(cfg, ctx);
    if (not) return typeof not === "string" ? stepFailed(not) : not;
    if (!onlyLinks(cfg)) return withAbout(await editNode.run(cfg, ctx), cfg.ref_id, cfg.about, ctx);
    const no = await linksRefused(cfg, ctx);
    if (no) return no;
    const page = withAccessedNodes({ status: "Success", ref_id: cfg.ref_id }, await describeNodes(await graphCtx(ctx), [cfg.ref_id]));
    return withAbout(page, cfg.ref_id, cfg.about, ctx);
  },
});

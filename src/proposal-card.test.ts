import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { buildCard, CARD_MAX_DIFF_VALUE, formatDiff } from "./proposal-card.js";
import { defineStep, type AnyStepDef, type StepContext } from "./core.js";
import { briefOf, proposalsCapability, proposeCall } from "./proposals.js";
import createNode from "./steps/lib/graph/create-node.js";
import editNode from "./steps/lib/graph/edit-node.js";
import createTriplet from "./steps/lib/graph/create-triplet.js";
import createBatch from "./steps/lib/graph/create-batch-triplet.js";
import createSchema from "./steps/lib/graph/create-schema.js";
import moveNode from "./steps/lib/graph/move-node.js";
import deleteEdge from "./steps/lib/graph/delete-edge.js";
import deleteNode from "./steps/lib/graph/delete-node.js";
import appGrant from "./steps/lib/app/grant.js";
import pkgInstall from "./steps/lib/package/install.js";
import addPage from "./steps/lib/knowledge/add-page.js";
import editPage from "./steps/lib/knowledge/edit-page.js";

const ctx = {} as StepContext<any>;
const describeOf = async (def: AnyStepDef, cfg: unknown) => {
  const d = await def.describe!(def.input.parse(cfg), ctx);
  return buildCard({ input: def.input.parse(cfg), title: d?.title ?? def.type, ...(d?.summary ? { summary: d.summary } : {}), ...(d ? { described: d } : {}) });
};

describe("proposal card", () => {
  it("generic fallback: one field per key, JSON for non-strings, cut and full=false", () => {
    const c = buildCard({ input: { a: "hi", b: { k: 1 }, c: 3, long: "z".repeat(600) }, title: "T" });
    assert.deepEqual(c.fields.slice(0, 3), [
      { label: "a", value: "hi" },
      { label: "b", value: '{"k":1}', kind: "code" },
      { label: "c", value: "3" },
    ]);
    assert.ok(c.fields[3]!.value.length <= 500 && c.fields[3]!.value.endsWith("… (see full input)"));
    assert.equal(c.full, false);
    assert.deepEqual(c.actions, { accept: "Accept", reject: "Reject" });
    const small = buildCard({ input: { a: "hi" }, title: "T", summary: "S" });
    assert.equal(small.full, true);
    assert.equal(small.summary, "S");
    assert.equal(small.v, 1);
  });

  it("formatDiff and diff field clamp budget", () => {
    const before = [
      "# Canvas Planning",
      "",
      "## Intro",
      "Line 1",
      "Line 2",
      "Line 3",
      "Line 4",
      "",
      "## Milestones: names and order",
      "- Existing bullet 1",
      "- Do not append a new milestone.",
      "- Existing bullet 3",
    ].join("\n");
    const after = before.replace(
      "- Do not append a new milestone.",
      "- Do not append a new milestone.\n- Organize features as a mini-roadmap inside each milestone.",
    );
    const diff = formatDiff(before, after, { context: 2 });
    assert.match(diff, /^@@ -10,3 \+10,4 @@ ## Milestones: names and order/m);
    assert.ok(diff.includes("+- Organize features as a mini-roadmap inside each milestone."));
    assert.ok(!diff.includes("Line 1"), "distant unchanged lines should be folded out");
    assert.equal(formatDiff(before, before), "");

    // Diff fields are not truncated at 500 chars; they clamp at CARD_MAX_DIFF_VALUE.
    const mediumDiff = "@@ -1,1 +1,2 @@\n line\n+" + "x".repeat(900);
    const card = buildCard({ input: {}, title: "T", described: { fields: [{ label: "Canvas Planning", value: mediumDiff, kind: "diff" }] } });
    assert.equal(card.full, true);
    assert.equal(card.fields[0]!.value, mediumDiff);

    const hugeDiff = "+" + "y".repeat(CARD_MAX_DIFF_VALUE + 200);
    const clamped = buildCard({ input: {}, title: "T", described: { fields: [{ label: "Canvas Planning", value: hugeDiff, kind: "diff" }] } });
    assert.equal(clamped.full, false);
    assert.ok(clamped.fields[0]!.value.length <= CARD_MAX_DIFF_VALUE);
  });

  it("keeps the first 12 keys", () => {
    const input = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`k${i}`, i]));
    const c = buildCard({ input, title: "T" });
    assert.equal(c.fields.length, 12);
    assert.equal(c.full, false);
  });


  it("graph/create-node", async () => {
    const c = await describeOf(createNode, { node_type: "Concept", node_data: { name: "Tea", n: 1 } });
    assert.equal(c.title, "Add Concept: Tea");
    assert.deepEqual(c.fields.map((f) => f.label), ["name", "n"]);
    assert.equal((await describeOf(createNode, { node_type: "Thing", node_data: { x: 1 } })).title, "Add Thing: Thing");
  });

  it("knowledge/add-page and knowledge/edit-page: a card about a PAGE, in the person's words, where the graph steps under them say link and node", async () => {
    // A new page: its name, the page it goes under, and what it says — plus inline editable fields.
    const added = await describeOf(addPage, { source_type: "Concept", source_data: { name: "Job" }, edge_type: "PARENT_OF", target_type: "Concept", target_data: { name: "Release Notes", description: "Writing release notes.", docs: "One line per change." } });
    assert.equal(added.title, "Add Concept: Release Notes");
    // Its description is the line under the title, never again in the fields.
    assert.equal(added.summary, "Writing release notes.");
    assert.deepEqual(added.fields.map((f) => [f.label, f.value]), [["Under", "Job"], ["Text", "One line per change."]]);
    assert.deepEqual(added.editable, [
      { key: "name", label: "Name", value: "Release Notes", required: true },
      { key: "description", label: "Description", value: "Writing release notes." },
      { key: "docs", label: "Text", value: "One line per change.", kind: "multiline" },
    ]);
    assert.deepEqual(
      addPage.applyEdits!(
        addPage.input.parse({ source_ref_id: "p1", edge_type: "PARENT_OF", target_type: "Concept", target_data: { name: "Release Notes", extra: 1 } }),
        {} as StepContext<any>,
        { name: "Ship Notes", description: "Updated", docs: "Two lines." },
      ),
      { source_ref_id: "p1", edge_type: "PARENT_OF", target_type: "Concept", target_data: { name: "Ship Notes", description: "Updated", docs: "Two lines.", extra: 1 }, create_schema_if_missing: false },
    );
    // The same call as the graph's own step is a link between two nodes.
    assert.match((await describeOf(createTriplet, { source_type: "Concept", source_data: { name: "Job" }, edge_type: "PARENT_OF", target_type: "Concept", target_data: { name: "Release Notes" } })).title, /^Add link: /);
    // An existing page put under a parent is no new page: the link's card, not editable.
    const linkOnly = await describeOf(addPage, { source_ref_id: "p1", edge_type: "PARENT_OF", target_ref_id: "c1" });
    assert.match(linkOnly.title, /^Add link: /);
    assert.equal(linkOnly.editable, undefined);
    // An edit: the same fields as graph/edit-node's, titled as a page's.
    const edited = await describeOf(editPage, { ref_id: "abc", edits: [{ old: "a", new: "b" }], node_data: { description: "d" } });
    assert.equal(edited.title, "Edit Concept: abc");
    assert.equal(edited.summary, "Changes its description, text");
    assert.deepEqual(edited.fields.map((f) => f.label), ["description", "Change text"]);

    // With a graph backend, edit-page prepares full resulting text in `editable` and guards stale overwrites in `applyEdits`.
    let liveDocs = "Deploy Tue-Thu.\nWatch 15m.";
    const graphCtxMock = {
      services: {
        graph: {
          reader: {
            getNode: async (id: string) =>
              id === "c-deploy" ? { ref_id: "c-deploy", name: "Deployment Policy", properties: { description: "Old desc", docs: liveDocs } } : null,
            getNodes: async () => [],
          },
        },
      },
    } as unknown as StepContext<any>;
    const editCfg = editPage.input.parse({ ref_id: "c-deploy", node_data: { description: "New desc" }, edits: [{ property: "docs", old: "Tue-Thu", new: "Mon-Thu" }] });
    const editDesc = await editPage.describe!(editCfg, graphCtxMock);
    assert.deepEqual(editDesc?.editable, [
      { key: "name", label: "Name", value: "Deployment Policy", required: true },
      { key: "description", label: "Description", value: "New desc" },
      { key: "docs", label: "Text", value: "Deploy Mon-Thu.\nWatch 15m.", kind: "multiline" },
    ]);
    const diffField = editDesc?.fields?.find((f) => f.label === "Change text");
    assert.equal(diffField?.kind, "diff");
    assert.ok(diffField?.value.includes("-Deploy Tue-Thu.") && diffField?.value.includes("+Deploy Mon-Thu.") && diffField?.value.includes(" Watch 15m."));
    assert.deepEqual(
      await editPage.applyEdits!(editCfg, graphCtxMock, { name: "Deployment Policy", description: "New desc", docs: "Deploy Mon-Thu.\nWatch 30m." }),
      {
        ref_id: "c-deploy",
        node_data: { description: "New desc" },
        edits: [{ property: "docs", old: "Deploy Tue-Thu.\nWatch 15m.", new: "Deploy Mon-Thu.\nWatch 30m." }],
      },
    );
    await assert.rejects(
      () => editPage.applyEdits!(editCfg, graphCtxMock, { name: "Deployment Policy", description: "Old desc", docs: liveDocs }),
      /No changes to save/,
    );
    liveDocs = "Changed by someone else.";
    await assert.rejects(
      () => editPage.applyEdits!(editCfg, graphCtxMock, { name: "Deployment Policy", description: "New desc", docs: "Deploy Mon-Thu." }),
      /not in docs/,
    );
  });

  it("graph/create-schema: a node type's card, its fields in the person's words; a type that exists only gains fields", async () => {
    const cfg = { type: "Airport", parent: "Place", type_description: "An airport, by its code.", attributes: { code: "string", city: "?string" } };
    const c = await describeOf(createSchema, cfg);
    assert.equal(c.title, "Add node type: Airport");
    assert.equal(c.summary, "An airport, by its code.");
    assert.deepEqual(c.fields.map((f) => [f.label, f.value]), [["Under", "Place"], ["Fields", "code: string, city: string (optional)"]]);
    const known = { services: { graph: { kind: "neo4j", schemas: { schema: async (t: string) => (t === "Airport" ? { type: "Airport" } : null) } } } } as unknown as StepContext<any>;
    assert.equal((await createSchema.describe!(createSchema.input.parse(cfg), known))?.title, "Add fields to node type: Airport");
    // A type a package keeps names it: the fields go into that package.
    const kept = { services: { ...known.services, packages: { typePackages: async (t: string) => (t === "Airport" ? ["acme/travel"] : []) } } } as unknown as StepContext<any>;
    const add = createSchema.input.parse({ type: "Airport", attributes: { gate: "?string" } });
    assert.deepEqual((await createSchema.describe!(add, kept))?.fields?.map((f) => [f.label, f.value]), [["Package", "acme/travel"], ["Fields", "gate: string (optional)"]]);
  });

  it("graph/edit-node", async () => {
    const c = await describeOf(editNode, { ref_id: "abc", node_data: { description: "d" }, properties_to_be_deleted: ["a", "b"] });
    assert.equal(c.title, "Edit node abc");
    assert.deepEqual(c.fields.map((f) => f.label), ["description", "Delete keys"]);
    assert.equal(c.fields[1]!.value, "a, b");
  });

  it("triplets", async () => {
    const one = await describeOf(createTriplet, { source_ref_id: "s1", target_type: "Concept", target_data: { name: "Tea" }, edge_type: "part of" });
    assert.deepEqual(one.fields.map((f) => f.value), ["s1 -PART_OF-> Tea"]);
    const mk = (n: number) => ({ triplets: Array.from({ length: n }, (_, i) => ({ source_ref_id: `a${i}`, target_ref_id: `b${i}`, edge_type: "E" })) });
    const ten = await describeOf(createBatch, mk(10));
    assert.equal(ten.fields.length, 10);
    assert.equal(ten.full, true);
    const many = await describeOf(createBatch, mk(13));
    assert.equal(many.fields.length, 11);
    assert.equal(many.fields[10]!.value, "+3 more");
    assert.equal(many.full, false);
  });

  it("move, delete-edge, delete-node, app/grant", async () => {
    const mv = await describeOf(moveNode, { ref_id: "n", edge_type: "PARENT_OF", direction: "reverse", to_ref_id: "p" });
    assert.deepEqual(mv.actions, { accept: "Move", reject: "Don't move" });
    assert.ok(mv.fields.some((f) => f.label === "To" && f.value === "p"));
    const de = await describeOf(deleteEdge, { source_ref_id: "a", edge_type: "PARENT_OF", target_ref_id: "b" });
    assert.ok(de.fields.length === 3 && de.fields.every((f) => f.danger));
    assert.deepEqual(de.actions, { accept: "Delete", reject: "Keep" });
    const dn = await describeOf(deleteNode, { ref_id: "n1" });
    assert.ok(dn.fields.every((f) => f.danger));
    assert.equal(dn.title, "Delete node n1");
    const g = await describeOf(appGrant, { name: "todo" });
    assert.equal(g.title, "Let app todo talk to the assistant as whoever opens it");
    // A grant is no error: the workflow under Details, the app named once, in the title.
    assert.deepEqual(g.fields, [{ label: "Workflow", value: "orchestrator", kind: "ref" }]);
    assert.deepEqual(g.actions, { accept: "Grant", reject: "Don't grant" });
    assert.match((await describeOf(appGrant, { name: "todo", workflow: "other" })).title, /run other/);
    const auto = await describeOf(appGrant, { name: "sec", automations: ["acme/a", "acme/b"] });
    assert.equal(auto.title, "Let app sec manage the schedules of 2 workflows");
    assert.deepEqual(auto.fields, [{ label: "Workflows", value: "acme/a, acme/b" }]);
    assert.equal((await describeOf(appGrant, { name: "sec", automations: ["acme/a"] })).title, "Let app sec manage the schedules of acme/a");
    const step = await describeOf(appGrant, { name: "stadeum/canvas/canvas", step: "proposal/decide" });
    assert.equal(step.title, "Let app stadeum/canvas/canvas approve and reject proposals for whoever opens it");
    assert.deepEqual(step.fields, [{ label: "Step", value: "proposal/decide", kind: "ref" }]);
    assert.deepEqual(step.actions, { accept: "Grant", reject: "Don't grant" });
  });

  it("package/install: the title, the package's description under it, the facts under Details", async () => {
    const hit = {
      package: "acme/linear", version: "1.0.0", license: "MIT", publisher: "acme", key: "abcdefghijklmnopqrstuvwxyz", index: "main", digest: "sha256:" + "a".repeat(64),
      detail: { apps: [{ title: "A" }], workflows: 2, steps: 1, concepts: 0, secrets: ["LINEAR_KEY"], can: { spends: false, acts: true, code: true } },
    };
    const c2 = { services: { packages: { search: async () => ({ packages: [hit] }) } } } as unknown as StepContext<any>;
    const input = pkgInstall.input.parse({ package: "acme/linear" });
    const d = await pkgInstall.describe!(input, c2);
    assert.equal(d!.summary, undefined, "no description on the index: the title alone");
    const card = buildCard({ input, title: d!.title!, described: d! });
    assert.deepEqual(card.fields.map((f) => f.label), ["Version", "Publisher", "Brings", "Can", "Needs", "Checked"]);
    assert.ok(card.fields.every((f) => !f.danger), "running code is a fact to read, not an error");
    assert.equal(card.fields[2]!.value, "1 app (A), 2 workflows, 1 step — TypeScript that runs inside this strut server");
    assert.equal(card.fields[4]!.value, "the secret LINEAR_KEY");
    const described = await pkgInstall.describe!(input, { services: { packages: { search: async () => ({ packages: [{ ...hit, description: "Linear issues." }] }) } } } as unknown as StepContext<any>);
    assert.equal(described!.summary, "Linear issues.");
    assert.deepEqual(card.actions, { accept: "Install", reject: "Don't install" });
  });
});

describe("proposeCall carries the card", () => {
  let dir = "";
  beforeEach(async () => void (dir = await mkdtemp(join(tmpdir(), "strut-card-"))));
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("record, brief and job.update; rationale stays out of the card; an old record reads", async () => {
    const seen: any[] = [];
    const cap = proposalsCapability(dir, { notify: (_j, u) => seen.push(u) });
    const plain = defineStep({ type: "dev/plain", description: "Do a thing. Then more.", input: z.object({ a: z.string() }), output: z.any(), async run() { return 1; } });
    const c = { runId: "r", path: "wf/t", scope: {}, input: undefined, emit: async () => {}, services: { proposals: cap }, job: "j", actor: "ann" } as unknown as StepContext;
    await proposeCall("dev/plain", plain as AnyStepDef, { a: "x" }, "because", c);
    const [rec] = await cap.list();
    assert.equal(rec!.card!.title, "Do a thing.");
    assert.deepEqual(rec!.card!.fields, [{ label: "a", value: "x" }]);
    assert.ok(!JSON.stringify(rec!.card).includes("because"));
    assert.equal(rec!.rationale, "because");
    assert.deepEqual(briefOf(rec!).card, rec!.card);
    // the job hears the title and the state, not the card
    assert.equal(seen[0].title, "Do a thing.");
    assert.equal(seen[0].state, "pending");
    assert.equal(seen[0].detail.card, undefined);
    const { card: _c, ...old } = rec!;
    assert.equal(briefOf(old).card, undefined);
  });
});

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { pagesOver } from "./throwaway.js";
import type { ConceptFilePage, ConceptFiles } from "./concept-seed.js";
import { MODEL_SECRET } from "./journeys/recorded.js";

describe("a branch's pages over the ones strut ships", () => {
  const job: ConceptFilePage = { ref_id: "file:Job.md", name: "Job", attributes: { description: "What a job is" }, docs: "Shipped wording.", parents: [], children: [{ ref_id: "file:App.md", name: "App" }] };
  const shipped: ConceptFiles = { get: async (n) => (n.toLowerCase().replace(/[^a-z0-9]+/g, "") === "job" ? job : undefined) };

  it("a page strut ships keeps its place with the branch's wording; one it does not ship is new; the rest are as shipped", async () => {
    const over = pagesOver(shipped, [{ name: "job", docs: "Branch wording." }, { name: "Brand New", docs: "Only here." }]);
    const read = await over.get("Job");
    assert.deepEqual([read?.docs, read?.attributes, read?.children.map((c) => c.name)], ["Branch wording.", { description: "What a job is" }, ["App"]]);
    assert.deepEqual(await over.get("brand new"), { ref_id: "file:branch/brandnew", name: "Brand New", attributes: {}, docs: "Only here.", parents: [], children: [] });
    assert.equal(await over.get("Nowhere"), undefined);
    assert.equal((await pagesOver(shipped, []).get("Job"))?.docs, "Shipped wording.");
  });

  it("on a graph of its own, a branch's wording is the page a read finds there: the one strut seeded rewritten, a new one made", async () => {
    const { openThrowaway } = await import("./throwaway.js");
    const { createRegistry } = await import("./steps/registry.js");
    const t = await openThrowaway({ registry: await createRegistry([]), admin: "strut", label: "branch pages", graph: true, pages: [{ name: "Job", docs: "Branch wording." }, { name: "Brand New", docs: "Only here." }] });
    try {
      // graph/find reads the graph alone: never the files a read falls back to.
      const docs = async (name: string) => ((await t.step("graph/find", { node_type: "Concept", where: { name }, limit: 1 })) as { nodes: Array<{ properties: { docs?: string } }> }).nodes[0]?.properties.docs;
      assert.equal(await docs("Job"), "Branch wording.");
      assert.equal(await docs("Brand New"), "Only here.");
      assert.ok(await docs("Workflow Builder"), "the other pages strut ships are seeded as they are");
    } finally {
      await t.close();
    }
  });
});

describe("what a throwaway strut's model calls may read", () => {
  it("model keys, the default model and the host's provider records; nothing else", () => {
    for (const name of ["ANTHROPIC_API_KEY", "OPENROUTER_API_KEY", "STRUT_LLM_MODEL", "STRUT_PROVIDERS"]) assert.ok(MODEL_SECRET.test(name), name);
    for (const name of ["STRUT_API_KEY", "GITHUB_TOKEN", "STRUT_PROVIDERS_X", "X_STRUT_PROVIDERS"]) assert.ok(!MODEL_SECRET.test(name), name);
  });
});

describe("a throwaway strut handed its registry", () => {
  it("installs a package that grants strut's own steps to the job, and a person's own secrets are theirs in its runs", async () => {
    const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { openThrowaway } = await import("./throwaway.js");
    const { createRegistry } = await import("./steps/registry.js");
    const dir = await mkdtemp(join(tmpdir(), "strut-throwaway-test-"));
    const pkg = join(dir, "pkg");
    await mkdir(join(pkg, "steps"), { recursive: true });
    await writeFile(join(pkg, "strut.yaml"), "package: test/grants\nversion: 0.1.0\nrequires:\n  optional: [OWN_TOKEN]\nprovides:\n  secrets: [OWN_TOKEN]\njob:\n  tools: [git/push]\n");
    await writeFile(
      join(pkg, "steps", "token.ts"),
      'import { z, defineStep } from "strut";\nexport default defineStep({ type: "test/grants/token", input: z.object({}), output: z.any(), async run(_c, ctx) { return { own: (await ctx.services.secrets.own?.get("OWN_TOKEN")) ?? null }; } });\n',
    );
    // As a journey copy opens one, the registry as handed: a package that grants the job strut's git/push.
    const grants = join(dir, "grants");
    await mkdir(grants, { recursive: true });
    await writeFile(join(grants, "strut.yaml"), "package: test/grants-only\nversion: 0.1.0\njob:\n  tools: [git/push]\n");
    await mkdir(join(grants, "workflows"), { recursive: true });
    await writeFile(join(grants, "workflows", "noop.yaml"), "name: test/grants-only/noop\nsteps:\n  - id: n\n    type: pack\n    config: { ok: true }\n");
    const copy = await openThrowaway({ registry: await createRegistry([]), admin: "pat", label: "test copy" }, { packages: [{ ref: `file:${grants}` }] }).catch((err) => {
      throw new Error(`a package granting git/push was refused: ${err instanceof Error ? err.message : err}`);
    });
    await copy.close();
    const t = await openThrowaway(
      { registry: await createRegistry([]), admin: "pat", ownSecrets: { OWN_TOKEN: "pat-token" }, ownSteps: true, label: "test strut" },
      { packages: [{ ref: `file:${pkg}` }] },
    ).catch((err) => {
      throw new Error(`it did not open: ${err instanceof Error ? err.message : err}`);
    });
    try {
      await t.strut.workspace.publishWorkflowByContent("own", ["name: own", "steps:", "  - id: t", "    type: test/grants/token", "    config: {}", ""].join("\n"));
      const r = await t.strut.run("own", {}, { actor: "pat", principal: "pat" });
      assert.deepEqual(r.output, { own: "pat-token" }, "a run whose principal is its admin holds the admin's own secret");
      const nobody = await t.strut.run("own", {}, {});
      assert.deepEqual(nobody.output, { own: null }, "a run that is nobody's holds none");
    } finally {
      await t.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("a run kept home", () => {
  it("records the version of a workflow it ran when home has the workflow but not that version, not active; a workflow home lacks stays the throwaway's", async () => {
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { openThrowaway, runKept } = await import("./throwaway.js");
    const { createRegistry } = await import("./steps/registry.js");
    const { WorkspaceManager } = await import("./workspace.js");
    const { MemoryRunStore } = await import("./store.js");
    const dir = await mkdtemp(join(tmpdir(), "strut-kept-test-"));
    const home = { store: new MemoryRunStore(), dataDir: join(dir, "home"), workspace: new WorkspaceManager(join(dir, "home-ws")) };
    const flow = (said: string) => ["name: w", "steps:", "  - id: s", "    type: pack", `    config: { said: ${said} }`, ""].join("\n");
    await home.workspace.publishWorkflowByContent("w", flow("home"));
    const t = await openThrowaway({ registry: await createRegistry([]), admin: "pat", ownSteps: true, label: "kept test" }, { workflows: [{ name: "w", yaml: flow("there") }] });
    try {
      await t.strut.workspace.publishWorkflowByContent("only-there", ["name: only-there", "steps:", "  - id: s", "    type: pack", "    config: { ok: true }", ""].join("\n"));
      const r = await runKept(t, home, "w", {}, {});
      assert.deepEqual(r.output, { said: "there" });
      const start = await home.store.getRunStart("w", r.runId);
      const meta = await home.workspace.getWorkflowMetadata("w");
      assert.equal(meta?.active, "v1", "home's own version stays the active one");
      const hashes = await Promise.all(Object.keys(meta!.versions).map((v) => home.workspace.getWorkflowHash("w", v)));
      assert.ok(start?.workflowHash && hashes.includes(start.workflowHash), "the version the run ran is one home has");
      assert.equal(Object.keys(meta!.versions).length, 2);
      await runKept(t, home, "w", {}, {});
      assert.equal(Object.keys((await home.workspace.getWorkflowMetadata("w"))!.versions).length, 2, "recorded once");
      await runKept(t, home, "only-there", {}, {});
      assert.equal(await home.workspace.getWorkflowMetadata("only-there"), null, "the work's own workflow is not home's");
    } finally {
      await t.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("a fresh sample's test person", () => {
  it("says yes at once to a card only an admin accepts, as the admin, and the run keeps the card and its yes; `approves` narrows it, and without it the card is held", async () => {
    const { z } = await import("zod");
    const { defineStep } = await import("./core.js");
    const { openThrowaway } = await import("./throwaway.js");
    const { createRegistry } = await import("./steps/registry.js");
    const applied: string[] = [];
    const gated = defineStep({
      type: "test/admin-only",
      description: "Change a thing only an admin may.",
      approver: "admin",
      input: z.object({ note: z.string() }),
      output: z.any(),
      async run(cfg) {
        applied.push(cfg.note);
        return { changed: cfg.note };
      },
    });
    const registry = { ...(await createRegistry([])), [gated.type]: gated as never };
    const yaml = ["name: ask", "steps:", "  - id: ask", "    type: meta/run-step", "    config:", "      type: test/admin-only", "      config:", '        note: "{{ input.note }}"', ""].join("\n");
    const sample = async (note: string, approves?: true | string[]) => {
      const t = await openThrowaway({ registry, admin: "pat", label: "yes test", ...(approves ? { approves } : {}) }, { workflows: [{ name: "ask", yaml }] });
      try {
        const r = await t.strut.run("ask", { note }, { actor: "pat", principal: "pat", trial: { case: "c", claims: [] } });
        assert.equal(r.status, "success", r.error?.message);
        const kept = (await t.strut.store.getRunEvents("ask", r.runId)).find((e) => e.type === "step.end" && (e as { path?: string }).path === "ask/ask#propose") as { output?: unknown } | undefined;
        const cards = await (t.strut.services as { proposals: import("./proposals.js").ProposalsCapability }).proposals.list();
        return { output: r.output as Record<string, unknown>, kept: kept?.output, cards };
      } finally {
        await t.close();
      }
    };

    const yes = await sample("first", true);
    assert.deepEqual(applied, ["first"], "applied there and then");
    assert.equal(yes.output["status"], "applied");
    assert.match(String(yes.output["decided"]), /^\[proposal-result\] \S+ applied · test\/admin-only "Change a thing only an admin may\."[\s\S]*"changed": "first"/);
    assert.equal(yes.cards.length, 1);
    assert.deepEqual([yes.cards[0]!.decision?.by, yes.cards[0]!.decision?.admin, !!yes.cards[0]!.reportedAt], ["pat", true, true], "decided by the person, as an admin, and told in the call");
    assert.deepEqual(yes.kept, { proposal: yes.cards[0]!.id, card: { step: "test/admin-only", title: "Change a thing only an admin may.", input: { note: "first" } }, yes: { by: "pat", status: "applied" } });

    for (const narrowed of [["other/*"], undefined]) {
      const held = await sample("second", narrowed);
      assert.equal(held.output["held"], true);
      assert.equal(held.cards.length, 0, "a held card is never made");
    }
    assert.deepEqual(applied, ["first"], "nothing more applied");
    assert.equal((await sample("third", ["test/*"])).output["status"], "applied");
  });

  it("pays nothing, whatever wallet its server's environment names: a yes to a purchase sends no sat", async () => {
    const { openThrowaway } = await import("./throwaway.js");
    const { createRegistry } = await import("./steps/registry.js");
    const t = await openThrowaway({ registry: await createRegistry([]), admin: "pat", label: "pay test", approves: true });
    try {
      const payer = await t.strut.payments.payer();
      await assert.rejects(payer!.pay({ invoice: "lnbc1", maxFeeMsat: 1 } as never), /wallet_refused: a throwaway strut pays nothing/);
      assert.equal(payer!.keysend, undefined, "nor sends to an address");
    } finally {
      await t.close();
    }
  });
});

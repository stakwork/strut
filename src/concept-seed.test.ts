import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { conceptFiles, hostConcepts, MEMORY_CONCEPTS, ORGANIZATION_CONCEPTS, parseConceptFile, PERSONAL_CONCEPTS, planConceptSeed, renderConceptPage, seedConcepts, stampOf, STRUT_CONCEPTS, type ConceptFile, type ConceptSet } from "./concept-seed.js";
import graphGet from "./steps/lib/graph/graph-get.js";
import { builderSystem, renderBuilderSystem } from "./ai/builder-system.js";
import conceptStep, { renderConceptSection } from "./steps/lib/context/concept.js";
import { accessedNodesOf, defineStep } from "./core.js";
import { runSingleStep } from "./run-step.js";
import { z } from "zod";
import { createRegistry } from "./steps/registry.js";
import { buildRegistryTools } from "./steps/core/agent.js";
import { createStrut } from "./createStrut.js";
import { serverConcepts } from "./server.js";
import { WorkspaceManager } from "./workspace.js";
import { MemoryRunStore } from "./store.js";
import { MemoryChatStore } from "./chat-store.js";
import type { GraphBackend } from "./graph/backend.js";
import { seedStrutDomain } from "./graph/schema-seed.js";
import { testBackends } from "./graph/test-util.js";
import { projectRun, runsThatRead } from "./graph/projector.js";
import { parsePrd } from "../kit/src/folds/prd.js";
import { readPlanFile } from "./graph/plans.js";
import { runWorkflow } from "./runner.js";

describe("concept files (pure)", () => {
  it("parses front matter into description + parent, the body into docs, and stamps the file", () => {
    const text = "---\ndescription: What it is.\nparent: Root\n---\nThe page.\n";
    assert.deepEqual(parseConceptFile("Child.md", text, "p/"), {
      name: "Child",
      description: "What it is.",
      attributes: { description: "What it is." },
      parents: ["Root"],
      docs: "The page.",
      stamp: stampOf("Child.md", text, "p/"),
    });
    assert.match(stampOf("Child.md", text, "p/"), /^p\/Child\.md@[0-9a-f]{12}$/);
    assert.deepEqual(parseConceptFile("Bare.md", "just docs", "p/"), { name: "Bare", attributes: {}, parents: [], docs: "just docs", stamp: stampOf("Bare.md", "just docs", "p/") });
  });

  it("reads the new form: named by `name` whatever its file, every attribute, every parent — and nothing the graph stamps or derives", () => {
    const text = "---\nname: acme/linear\ndescription: The tracker's code\nrepo: acme/linear\nalt_names: [Linear code]\nref_id: r-1\nunique_source_id: someone/else@1\ntext_embeddings: [0.1]\ndocs: not the body\nparents:\n  - Law\n  - Repos\n---\nIts README.\n";
    assert.deepEqual(parseConceptFile("anything.md", text, "p/"), {
      name: "acme/linear",
      description: "The tracker's code",
      attributes: { description: "The tracker's code", repo: "acme/linear", alt_names: ["Linear code"] },
      parents: ["Law", "Repos"],
      docs: "Its README.",
      stamp: stampOf("anything.md", text, "p/"),
    });
    assert.deepEqual(parseConceptFile("law.md", "---\nname: Law\nparents: Root\n---\n", "p/").parents, ["Root"], "one parent may be written bare");
    assert.deepEqual(parseConceptFile("law.md", "---\nname: Law\n---\n", "p/").parents, []);
    // The old form's `parent` beside a `name` is a parent too, never an attribute:
    // Packages was written so (2026-12-04) and was in no tree.
    const mixed = parseConceptFile("Packages.md", "---\nname: Packages\ndescription: d\nparent: Job\n---\n", "p/");
    assert.deepEqual([mixed.parents, mixed.attributes], [["Job"], { description: "d" }]);
    assert.deepEqual(parseConceptFile("law.md", "---\nname: Law\nparents: [Root]\nparent: Root\n---\n", "p/").parents, ["Root"], "named twice, once");
    assert.throws(() => parseConceptFile("n.md", "---\nname: 2024\n---\n", "p/"), /a page's name is a string/);
    assert.throws(() => parseConceptFile("n.md", "---\nname: ''\n---\n", "p/"), /a page's name is a string/);
    assert.throws(() => parseConceptFile("n.md", "---\nname: N\nparents: [1]\n---\n", "p/"), /parents is a list of Concept names/);
  });

  it("reads a page's claims block in either form: each claim's sentence and its cases, never an attribute, never the page's docs", () => {
    const block = ["claims:", "  - text: It says yes.", "    workflow: orchestrator", "    cases:", "      - prompt: Can you use bash?", "      - prompt: Can you read a PDF?", "  - text: It is brief."].join("\n");
    const claims = [
      { text: "It says yes.", cases: [{ workflow: "orchestrator", input: { prompt: "Can you use bash?" } }, { workflow: "orchestrator", input: { prompt: "Can you read a PDF?" } }] },
      { text: "It is brief.", cases: [] },
    ];
    const old = parseConceptFile("Rules.md", `---\ndescription: The rules\n${block}\n---\nBe kind.\n`, "p/");
    assert.deepEqual([old.name, old.attributes, old.docs, old.claims], ["Rules", { description: "The rules" }, "Be kind.", claims]);
    const now = parseConceptFile("r.md", `---\nname: Rules\ndescription: The rules\n${block}\n---\nBe kind.\n`, "p/");
    assert.deepEqual([now.attributes, now.claims], [{ description: "The rules" }, claims], "not an attribute in the new form");
    assert.equal(parseConceptFile("Bare.md", "just docs", "p/").claims, undefined);
    // A block that is not one is left out, and the page is still a page: cases with no workflow to run them, a list of strings.
    assert.equal(parseConceptFile("Rules.md", "---\nclaims:\n  - text: x\n    cases:\n      - prompt: y\n---\nd", "p/").claims, undefined);
    assert.equal(parseConceptFile("Rules.md", "---\nclaims: [a, b]\n---\nd", "p/").docs, "d");
    // A claim names its checks as a workflow's claims block does; one that names none gets the standard check later.
    const checked = parseConceptFile("Rules.md", "---\nclaims:\n  - text: It bakes.\n    checks:\n      - { type: acme/pods/baked, policy: always }\n  - text: It is brief.\n---\nd", "p/");
    assert.deepEqual(checked.claims, [
      { text: "It bakes.", cases: [], checks: [{ type: "acme/pods/baked", policy: "always" }] },
      { text: "It is brief.", cases: [] },
    ]);
    assert.equal(parseConceptFile("Rules.md", "---\nclaims:\n  - text: x\n    checks: []\n---\nd", "p/").claims, undefined, "an empty list of checks is no block");
    // Writing the page's text back keeps the block byte for byte (a change of its docs is a diff of its docs).
    assert.ok(!renderConceptPage({ ...now, docs: "Be kinder." }).includes("claims"), "a page rendered anew carries no block");
  });

  it("renders a page that reads back as it was, byte for byte", () => {
    const page = { name: "acme/linear", attributes: { repo: "acme/linear", description: "Its code", alt_names: ["a", "b"] }, parents: ["Repos", "Law"], docs: "---\nIts README." };
    const text = renderConceptPage(page);
    assert.equal(text, "---\nname: acme/linear\nalt_names:\n  - a\n  - b\ndescription: Its code\nrepo: acme/linear\nparents:\n  - Law\n  - Repos\n---\n---\nIts README.\n");
    const back = parseConceptFile("concept-acmelinear.md", text, "p/");
    assert.deepEqual([back.name, back.attributes, back.parents, back.docs], [page.name, page.attributes, ["Law", "Repos"], page.docs]);
    assert.equal(renderConceptPage(back), text);
    assert.equal(renderConceptPage({ name: "Law", attributes: {}, parents: [] }), "---\nname: Law\n---\n", "a root with no docs");
  });

  it("plans create / keep / update / skip by the stamp, a legacy path counting as ours", () => {
    const stamp = "strut/concepts/Job.md@aaaaaaaaaaaa";
    const legacy = ["lab/job/concepts/Job.md@"];
    assert.equal(planConceptSeed(null, stamp), "create");
    assert.equal(planConceptSeed({ ref_id: "r", unique_source_id: stamp }, stamp), "keep");
    assert.equal(planConceptSeed({ ref_id: "r", unique_source_id: "strut/concepts/Job.md@bbbbbbbbbbbb" }, stamp), "update");
    assert.equal(planConceptSeed({ ref_id: "r", unique_source_id: stamp, deleted: true }, stamp), "update", "a deleted page of ours comes back");
    assert.equal(planConceptSeed({ ref_id: "r" }, stamp), "skip", "no stamp: a person's page");
    assert.equal(planConceptSeed({ ref_id: "r", unique_source_id: "other/Job.md@aaaaaaaaaaaa" }, stamp), "skip");
    assert.equal(planConceptSeed({ ref_id: "r", deleted: true }, stamp), "skip", "a person's deleted page stays deleted");
    assert.equal(planConceptSeed({ ref_id: "r", unique_source_id: "lab/job/concepts/Job.md@aaaaaaaaaaaa" }, stamp), "skip", "a legacy path counts only when the set names it");
    assert.equal(planConceptSeed({ ref_id: "r", unique_source_id: "lab/job/concepts/Job.md@aaaaaaaaaaaa" }, stamp, legacy), "keep", "same text: kept, stamp and all");
    assert.equal(planConceptSeed({ ref_id: "r", unique_source_id: "lab/job/concepts/Job.md@cccccccccccc" }, stamp, legacy), "update");

    // A seed always matches git: the same stamp over text edited in the
    // graph is put back; a field the file does not set is not the seed's.
    const file = { attributes: { description: "The job." }, docs: "How a job works." };
    const node = { ref_id: "r", unique_source_id: stamp, description: "The job.", docs: "How a job works." };
    assert.equal(planConceptSeed(node, stamp, [], file), "keep", "the file's text: nothing to write");
    assert.equal(planConceptSeed({ ...node, docs: "Edited in the graph." }, stamp, [], file), "update", "edited docs are put back");
    assert.equal(planConceptSeed({ ...node, description: "Edited." }, stamp, [], file), "update", "an edited description is put back");
    assert.equal(planConceptSeed({ ...node, description: "Added in the graph." }, stamp, [], { attributes: {}, docs: file.docs }), "keep", "a field the file does not set is left as it is");
    assert.equal(planConceptSeed({ ref_id: "r", docs: "A person wrote this." }, stamp, [], file), "skip", "a person's page stays theirs");

    // A page made here and then shipped in git: its text is the file's, so it is the file's page.
    const handed = { ref_id: "r", description: "The job.", docs: "How a job works." };
    assert.equal(planConceptSeed(handed, stamp, [], file), "update", "the file's text, no stamp: taken and stamped");
    assert.equal(planConceptSeed({ ...handed, extra: "kept" }, stamp, [], file), "update", "a field the file does not set is no difference");
    assert.equal(planConceptSeed({ ...handed, description: "Other." }, stamp, [], file), "skip", "another description: a person's page");
    assert.equal(planConceptSeed({ ...handed, deleted: true }, stamp, [], file), "skip", "a deleted page with no stamp stays deleted");
    assert.equal(planConceptSeed({ ...handed, unique_source_id: "other/Job.md@aaaaaaaaaaaa" }, stamp, [], file), "skip", "someone else's stamp: never taken");
    assert.equal(planConceptSeed({ ref_id: "r", description: "The job." }, stamp, [], { attributes: { description: "The job." } }), "skip", "a file with no docs has no text to know its page by");

    // A package's set (`keepEdited`, plans/marketplace.md §3): an edit is kept,
    // and a deleted node under the name is taken — the install checked every live one.
    assert.equal(planConceptSeed({ ...node, docs: "Edited in the graph." }, stamp, [], file, true), "keep", "an edit made here stays");
    assert.equal(planConceptSeed(node, stamp, [], file, true), "keep");
    assert.equal(planConceptSeed({ ref_id: "r", unique_source_id: "other/Job.md@aaaaaaaaaaaa", deleted: true }, stamp, [], file, true), "update", "a deleted page is nobody's");
    assert.equal(planConceptSeed({ ref_id: "r", docs: "A person wrote this." }, stamp, [], file, true), "skip", "a live page of someone else's is never written");

    // Every attribute the file carries is compared, lists by value.
    const rich = { attributes: { description: "The job.", repo: "acme/x", alt_names: ["J"] }, docs: file.docs };
    assert.equal(planConceptSeed({ ...node, repo: "acme/x", alt_names: ["J"] }, stamp, [], rich), "keep");
    assert.equal(planConceptSeed({ ...node, repo: "acme/y", alt_names: ["J"] }, stamp, [], rich), "update", "an edited attribute is put back");
    assert.equal(planConceptSeed({ ...node, repo: "acme/x", alt_names: ["K"] }, stamp, [], rich), "update");

    // A package's set: any file of it is ours, and a page a release moved to
    // another file (the old form rebuilt under its key) is written again.
    const moved = "pkg/acme/x/concept-job.md@aaaaaaaaaaaa";
    assert.equal(planConceptSeed({ ref_id: "r", unique_source_id: "pkg/acme/x/Job.md@aaaaaaaaaaaa" }, moved, [], file, true, "pkg/acme/x/"), "update");
    assert.equal(planConceptSeed({ ref_id: "r", unique_source_id: "pkg/acme/xy/Job.md@aaaaaaaaaaaa" }, moved, [], file, true, "pkg/acme/x/"), "skip", "another package's page");
    assert.equal(planConceptSeed({ ref_id: "r", unique_source_id: "pkg/acme/x/Job.md@aaaaaaaaaaaa" }, moved, [], file, true), "skip", "only a package's set reads another file as its own");
  });

  it("ships Job as a root, Workflow Builder under it and App under Workflow Builder: building is a kind of job, workspace-general, the legacy lab stamps named, Workflow Build and Job App retired", async () => {
    const read = async (file: string) => parseConceptFile(file, await readFile(join(STRUT_CONCEPTS.dir, file), "utf-8"), STRUT_CONCEPTS.prefix);
    const wb = await read("Workflow Builder.md");
    const job = await read("Job.md");
    assert.deepEqual(job.parents, [], "Job is a root");
    // One agent (plans/one-job-agent.md §1): what is built here is a kind
    // of job, its kinds (App, a package's or a deployment's own) under it.
    assert.deepEqual(wb.parents, ["Job"], "Workflow Builder is a kind of job");
    for (const c of [wb, job]) assert.ok(c.description && c.docs?.includes("PARENT_OF"), c.name);
    // `Workflow Build` — the builder's entry under Job while the
    // orchestrator read Job alone — stays retired. A workflow or an app
    // published HERE the job builds itself, by its own docs; one on a peer
    // is that server's builder's, run on a thread of its own.
    assert.deepEqual(STRUT_CONCEPTS.retired, ["Workflow Build.md", "Job App.md", "Worker Tasks.md", "HTML Artifact Design Style.md"]);
    assert.ok(job.docs!.includes('meta/run-workflow { name: "builder", input: { prompt, session: "<your job id>/build", peer } }'), job.docs);
    assert.ok(job.docs!.includes("an APP published here, to build, change, test or debug") && job.docs!.includes("`Workflow Builder` Concept"), job.docs);
    // The page is a kind's page in a job's prompt, cut at 6,000 characters
    // (context/concept): what a `human` step needs moved to Worker Tasks,
    // which the package holding the Workers app ships (2026-12).
    assert.ok(wb.docs!.length < 6000, `Workflow Builder is read whole as a job's kind: ${wb.docs!.length}`);
    // A request for a page or a game once came back as a loose index.html
    // with no app made: the page says what such a request is (2026-12).
    assert.ok(wb.docs!.includes("is an App: read the App\npage first, make it with `app/init` and publish it"), wb.docs);
    assert.ok(wb.docs!.includes("Before you write one, open the `Worker Tasks` Concept under this one, where"), "and says where they went");
    // `{{ input.urls.pod }}` is strut's own: the address a job's check
    // reaches what the job holds at (browser/verify's description has it).
    for (const c of [wb, job]) assert.doesNotMatch(c.docs!, /hive|@<slug>|(?<!input\.urls\.)\bpod\b|pull request/i, `${c.name} names nothing one deployment has`);
    // Looking at a site is a kind of job work, with a page of its own.
    const browser = await read("Browser.md");
    assert.deepEqual(browser.parents, ["Job"]);
    assert.ok(browser.description && browser.docs!.includes("browser-explore") && browser.docs!.includes("[captcha-answer]"));
    assert.doesNotMatch(browser.docs!, /hive|@<slug>|\bpod\b|pull request/i, "Browser names nothing one deployment has");
    // Artifact styling ships under Job as a seeded Concept.
    const artifactStyle = await read("Artifact Design Style.md");
    assert.deepEqual(artifactStyle.parents, ["Job"]);
    assert.equal(artifactStyle.description, "Use anytime an artifact is created for human consumption; default to the most user-friendly visual version (styled HTML unless plain text or Markdown is requested).");
    assert.ok(artifactStyle.docs!.includes("--accent: #0071e3;") && artifactStyle.docs!.includes("Example: a slide deck"));
    assert.doesNotMatch(artifactStyle.docs!, /hive|@<slug>|\bpod\b|pull request/i, "Artifact Design Style names nothing one deployment has");
    // Product Development ships as a root Concept with its general product-building Concepts under it.
    const prodDev = await read("Product Development.md");
    assert.deepEqual(prodDev.parents, []);
    assert.equal(prodDev.description, "How the organization builds products.");
    assert.equal(prodDev.docs, "Parent for product-building Concepts.");
    const storyMap = await read("User Story Mappings.md");
    assert.deepEqual(storyMap.parents, ["Product Development"]);
    assert.equal(storyMap.description, "Open when framing a product or feature idea, mapping user journeys, slicing outcome-focused releases, or testing risky product assumptions using User Story Mapping methodology.Use this content to help guide or answer questions when User Story, User Journeys come up in feature or product discussions");
    assert.ok(storyMap.docs!.includes("# User Story Mappings") && storyMap.docs!.includes("mrjeffpatton/Story-Mapping-Plugin-Resources"));
    assert.doesNotMatch(storyMap.docs!, /hive|@<slug>|\bpod\b|pull request/i, "User Story Mappings names nothing one deployment has");
    for (const [file, must] of [
      ["Feature & Workflow Design Sequence.md", ["User Stories First", "Distill & Review Requirements", "Architecture Review"]],
      ["Include Date and Time in Logs.md", ["ISO 8601 UTC", "date and time"]],
      ["Naming and Labels.md", ["Avoid ambiguous terms", "plain language"]],
      ["No Programming Timelines or Complexity Bias.md", ["Never provide timelines", "complexity"]],
      ["Reserve Red for Uncaught Exceptions.md", ["uncaught exception", "yellow (amber)"]],
    ] as const) {
      const page = await read(file);
      assert.deepEqual(page.parents, ["Product Development"], file);
      assert.ok(page.description, `${file} has description`);
      for (const phrase of must) assert.ok(page.docs!.includes(phrase), `${file} includes ${phrase}`);
      assert.doesNotMatch(page.docs!, /hive|@<slug>|\bpod\b|pull request|\bpeel\b/i, `${file} names nothing one deployment has`);
    }
    // The App page (plans/apps.md §8): the builder's prompt for an app, one
    // of the kinds under Workflow Builder — the layout, the kit's hooks,
    // the grants, routines, the four shapes.
    const app = await read("App.md");
    assert.deepEqual(app.parents, ["Workflow Builder"]);
    for (const must of ["app.yaml", "grants", "useLaunch", "useRun", "never on a render", "llm", "@/components/ui", "strut/views", "app/build", "app/publish", "wallet:", "useWallet", "useTransaction", "Pending is not failed", "Packages → Repos", "never `ghost`"]) assert.ok(app.docs!.includes(must), must);
    assert.doesNotMatch(app.docs!, /hive|@<slug>|\bpod\b/i, "names nothing one deployment has");
    // A game is a kind of app: its page under App, read when the builder
    // makes one — the starter, the loop, input, assets, physics, the look.
    const game = await read("Game.md");
    assert.deepEqual(game.parents, ["App"]);
    for (const must of ['template: "game"', "useFrame", "touch-action: none", "useGLTF", "data: URL", "useAppState", "useChannel", "permissions:", "window.__debug", "keydown"]) assert.ok(game.docs!.includes(must), must);
    assert.doesNotMatch(game.docs!, /hive|@<slug>|\bpod\b/i, "names nothing one deployment has");
    // Work by people — the `Worker Tasks` page and App's worker apps — left
    // strut in 2026-12 with the Workers app (src/apps/workers-app.ts): the
    // package that holds it ships them, under Workflow Builder. App keeps a
    // pointer, true where no such package is installed too.
    assert.ok(!existsSync(join(STRUT_CONCEPTS.dir, "Worker Tasks.md")), "strut ships no Worker Tasks page");
    assert.ok(app.docs!.includes("## Worker apps") && app.docs!.includes("`worker: <publisher>/<name>`") && app.docs!.includes("is on the `Worker Tasks`\nConcept under `Workflow Builder`"), "App points to it");
    assert.ok(!app.docs!.includes("strut/tasks") && !app.docs!.includes("task/"), "and names no step or page of the task store strut once kept");
    assert.ok(!app.docs!.includes("## Worker apps: people as a step of a workflow") && !app.docs!.includes("strut/workers"), "and no longer carries it");
    // No job side of an app (retired 2026-10-22, with the `Job App` page):
    // an app is the builder's, handed over by NAME — the job agent passes
    // the builder's deliverable on — and a page over the job's own results
    // is an HTML file in its directory. The App page says the same to the
    // builder: hand it over by name, never as a directory.
    assert.ok(job.docs!.includes('{ kind: "app", app: "<name>" }'), job.docs);
    assert.ok(job.docs!.includes("HTML page in your directory"), job.docs);
    assert.ok(!job.docs!.includes("Job App") && !job.docs!.includes("app/init"), "nothing points at the retired kind");
    assert.ok(app.docs!.includes('{ id, kind:\n"app", title, app: "<name>" }') || app.docs!.includes('app: "<name>"'), "the builder hands an app over by name");
    assert.ok(app.docs!.includes("never hand over an app directory"), "an app is never a file deliverable");
    assert.ok(!app.docs!.includes("## A job's app"), "App stays the builders' manual");
    assert.deepEqual(STRUT_CONCEPTS.legacyPrefixes, ["lab/builder/concepts/", "lab/job/concepts/"]);
  });

  it("ships Plan under Job: what the plan file holds, and claims with their cases in place of a rule per failure", async () => {
    const plan = parseConceptFile("Plan.md", await readFile(join(STRUT_CONCEPTS.dir, "Plan.md"), "utf-8"), STRUT_CONCEPTS.prefix);
    // A kind of job work: the orchestrator lists it by its description and
    // passes it as `kind`, and the job opens it every turn.
    assert.deepEqual(plan.parents, ["Job"]);
    // The description is the one line the orchestrator routes by. It says a JOB writes the plan, whatever
    // the work is made of: without that, asked to plan a workflow and an app, a real model wrote the plan
    // in its own reply and started no plan job (2026-11-21).
    assert.match(plan.description!, /A job writes the plan/);
    assert.match(plan.description!, /code in repositories, workflows and apps here, documents/);
    // The file's parts are named, since several agents read and write it;
    // the person reads the reply alone.
    for (const must of ["`plan.md`", "Work items", "Contracts", "Open questions", "each with a default", "Progress", '"Go" takes every default']) assert.ok(plan.docs!.includes(must), must);
    // A go sent before the plan existed is not a go on it: "do the strut change", 41 s before the plan
    // came back, let its five questions be answered by their defaults unseen (2026-11-25, strut#906).
    assert.ok(plan.docs!.includes("started the plan, not the work"));
    // plans/orchestrator-plans.md, ruling 7: what goes wrong (access control
    // built too deep, a migration nobody needs) is a CASE of the page's one
    // claim, never a rule on the page.
    assert.doesNotMatch(plan.docs!, /auth|token|migrat|backward/i, "no rule per failure");
    assert.doesNotMatch(plan.docs!, /hive|@<slug>|\bpod\b/i, "names nothing one deployment has");
    // A plan need not be about code at all (ruled 2026-11-21): the page
    // speaks of a repository in one sentence, which applies only to work
    // that is in one, and an item names repositories only if it has any.
    assert.equal(plan.docs!.match(/repositor/g)?.length, 2);
    assert.match(plan.docs!, /Work in\s+a repository goes on one branch there for the whole plan, and ends as\s+one pull request\./);
    assert.match(plan.docs!, /its repositories if it has any/);
    // The person may never have built software, or may be a developer (2026-11-22): the questions are about
    // what gets built, in words the person can answer; how it is built the job decides and records, where a
    // developer reads it. And a plan always looks for a smaller one.
    assert.match(plan.docs!, /someone\s+who\s+has\s+never\s+built\s+software\s+can\s+answer\s+it,\s+unless\s+the\s+request\s+shows\s+the\s+person\s+builds\s+software\s+themselves/);
    // Few questions, whatever the brief lists: the orchestrator's real briefs ("Consider: … unit conversion, stock
    // tracking, saving past days, scaling") drew 6 to 8 questions, a bakery owner's whole conversation 7 and 8
    // (2026-11-22). The number is how many there often are, never a cap: a plan can be a dozen lines or a thousand,
    // and a large one can have ten real questions. The smaller plan is planned and its cuts named, not each asked.
    // Two or three, and around five requirements (2026-12-17): the cards real jobs wrote were about 600 words, a
    // wall of text again. The count of requirements is what the card shows before folding the rest (PrdCard's
    // FOLD), said with its reason.
    assert.match(plan.docs!, /the few whose answer would\s+change the plan, often two or three\./);
    assert.match(plan.docs!, /the requirements most important first, around five\s+\(the person sees the first five; the rest fold away\)/);
    assert.doesNotMatch(plan.docs!, /at most|\bmust\b|never more/, "no hard cap on the questions");
    assert.match(plan.docs!, /Every other\s+choice is yours, how it is built above all, even when the request\s+raises it/);
    assert.match(plan.docs!, /First look for a smaller plan[^]*plan that one, and say what it leaves out/);
    // The questions are the reply's `ask`, named beside `text`, and tied to the job's own rule for one ("if you
    // cannot go on without a decision"): with defaults on every question, the real briefs left them in the text
    // 4 times of 6 on main's page; with the reason, 13 of 15 cases sent `ask` (2026-11-22).
    // Since 2026-12-09 the questions are a Requirements card (plans/requirements-card.md), still tied to the reply's
    // `ask`, one line of it, so the job stops for the person's go.
    assert.match(plan.docs!, /a short overview as\s+your `text`, the plan's requirements and open questions as the\s+Requirements card, and one line of `ask` saying it waits for them, since\s+you cannot go on without their go/);
    assert.match(plan.docs!, /\{ id: "prd", kind: "prd", title, path: "prd\.json", label:\s+"Requirements" \}/);
    // The card's shape is on the page, as an example the kit's parsePrd reads: pointed at
    // plans/requirements-card.md, which a job cannot open, 16 plan jobs of 16 wrote a card Jamie could
    // not draw (`suggestion`, options as strings, `values`, no `v`; 2026-12-17), and 16 of 16 could with
    // it. It is about none of the page's cases: a bakery example had the bakery case copy its decision.
    // The page is read whole. parsePrd reads whatever a job makes of the shape, so "it reads" says
    // nothing of the example: it comes back exactly as written, every field the card's own.
    const card = plan.docs!.match(/```json\n([^]*?)\n```/)?.[1];
    assert.ok(card, "the card's example");
    const read = parsePrd(card!);
    assert.ok(read.ok, read.ok ? "" : read.problems.join("; "));
    assert.deepEqual(read.prd, JSON.parse(card!));
    assert.ok(plan.docs!.length < 6000, `Plan is read whole as a job's kind: ${plan.docs!.length}`);
    // The items block's example is the same plan as the card's, about none of the cases: a cake plan
    // there had the bakery case title its plans "Custom cake orders" (2026-12-17). It reads as a plan.
    const block = readPlanFile(plan.docs!.match(/```\n(---\n[^]*?\n---)\n```/)?.[1] ?? "");
    assert.deepEqual([block?.title, block?.items.map((i) => i.state)], [JSON.parse(card!).title, ["done", "planned", "later"]]);
    assert.match(plan.docs!, /The detail is in `plan\.md`\s+for whoever wants it/);
    // The review reads the item's work (its job, what it published), not the reply that hands it back: told
    // "finished and verified", the plan's job only edited its file (2026-11-22, a whole conversation).
    assert.match(plan.docs!, /Check what it made against\s+the plan, from its job's work rather than the report/);
    assert.equal(plan.claims?.length, 2);
    assert.deepEqual(
      plan.claims!.map((claim) => claim.cases.map((c) => [c.workflow, (c.input as { kind?: string }).kind])),
      [
        [
          ["job", "Plan"],
          ["job", "Plan"],
        ],
        [
          ["job", "Plan"],
          ["job", "Plan"],
        ],
      ],
      "each case is a plan job",
    );
  });

  it("ships Requirements First under Job and Asking About Needs under Orchestrator, whose check on the question sits on Orchestrator", async () => {
    const read = async (file: string) => parseConceptFile(file, await readFile(join(STRUT_CONCEPTS.dir, file), "utf-8"), STRUT_CONCEPTS.prefix);
    const first = await read("Requirements First.md");
    const asking = await read("Asking About Needs.md");
    assert.deepEqual([first.parents, asking.parents], [["Job"], ["Orchestrator"]]);
    // A lean in the person's tone, not a rule against technical questions (plans/requirements-card.md).
    assert.match(first.docs!, /With someone who talks in technical terms, a technical question is fine when it helps/);
    assert.match(first.docs!, /two or more decisions for the person hands them back as the Requirements card[^]*a single question stays one line/);
    assert.match(asking.docs!, /`Requirements First` Concept under `Job`/);
    // A claim for each kind of asker, each case a plan job.
    const cases = (c: ConceptFile) => c.claims!.map((claim) => claim.cases.map((x) => [x.workflow, (x.input as { kind?: string }).kind ?? null]));
    assert.deepEqual(cases(first), [[["job", "Plan"], ["job", "Plan"]], [["job", "Plan"], ["job", "Plan"]]]);
    // The assistant's, its own turn on both askers, is on the root: a check judges only work that opened its
    // page, every turn opens Orchestrator, and most asked their question without opening this one (peel, 2026-12).
    assert.equal(asking.claims, undefined);
    const orchestrator = await read("Orchestrator.md");
    const fits = orchestrator.claims!.find((c) => c.text.startsWith("Its question, when it asks one, fits the asker"));
    assert.deepEqual(
      fits?.cases.map((x) => [x.workflow, (x.input as { prompt?: string }).prompt?.slice(0, 20)]),
      [
        ["orchestrator", "I run a small bakery"],
        ["orchestrator", "Add Google sign-in t"],
      ],
    );
  });

  it("ships the rules not every turn needs as pages under Orchestrator, each with a description that says when to open it", async () => {
    const read = async (file: string) => parseConceptFile(file, await readFile(join(STRUT_CONCEPTS.dir, file), "utf-8"), STRUT_CONCEPTS.prefix);
    const files = (await readdir(STRUT_CONCEPTS.dir)).filter((f) => f.endsWith(".md"));
    const under = (await Promise.all(files.map(read))).filter((c) => c.parents.includes("Orchestrator")).map((c) => c.name).sort();
    assert.deepEqual(under, ["App Grants", "Asking About Needs", "Installing Packages", "Peers and Lookups", "Public View", "Secrets", "Work for People"]);
    for (const name of under) {
      const page = await read(`${name}.md`);
      assert.match(page.description ?? "", /^Open (when|before) /, `${name}: a trigger, so the turn knows when to open it`);
      assert.ok(page.docs?.trim(), name);
    }
    // The rules themselves stay one page every turn reads in full: these are listed after them, name + description.
    assert.match((await read("Orchestrator.md")).docs!, /listed immediately after these rules\. On every turn, when one applies according to its description, open that Concept \(`graph\/graph-get`\) and follow it\./);
  });

  it("ships Dream as a root with a page per kind of source under it: the dream's rules, general, none of them naming a kind of task", async () => {
    const read = async (file: string) => parseConceptFile(file, await readFile(join(STRUT_CONCEPTS.dir, file), "utf-8"), STRUT_CONCEPTS.prefix);
    const dream = await read("Dream.md");
    assert.deepEqual(dream.parents, [], "a root: the dream's own tree");
    assert.ok(dream.description && dream.docs?.includes("PARENT_OF"), "says its children are the sources");
    // What holds for any source: the posture, what a lesson is, the three things, where a lesson goes.
    for (const must of ["You tend a tree of Concepts", "## What is a lesson", "THE CLAIM.", "WHAT WAS SAID.", "THE CHANGE.", "## Where a lesson goes", "stuck", "Never\nrewrite a Concept"]) assert.ok(dream.docs!.includes(must), must);
    // A root is never edited, only the pages under it (ruled 2026-11-13): a lesson for almost every turn is a page
    // directly under the root, whose description the assistant always sees in the root's list.
    assert.ok(dream.docs!.includes("never the root itself") && dream.docs!.includes("a Concept directly under the\n  root"), dream.docs);
    assert.doesNotMatch(dream.docs!, /docs of the tree's\s+root/);
    // The dream changes the tree itself; review is the tree's switch, said by the tool's answer (ruled 2026-11-13).
    assert.match(dream.docs!, /Make the smallest change[^]*make it now/);
    assert.doesNotMatch(dream.docs!, /nothing changes until|A person decides each one/);
    // The page such a lesson goes on may not exist yet (made later in the run, or waiting on a person): its claim is
    // written now, on the page the new one will sit under (a real model held it back otherwise).
    assert.match(dream.docs!, /does not exist yet, write the claim on the Concept the new one\s+will sit under/);
    // A page from git is put back on every start, so where a change to one is skipped (a deployed strut), the
    // lesson goes on a page under it, the workspace's own (2026-11-22): otherwise a box never learns about a page
    // strut ships, such as Plan.
    assert.match(dream.docs!, /comes from git, and a change to it is skipped[^]*Make the change on a Concept under it instead/);
    // The first source: the conversations dream/turns hands over.
    const convs = await read("Assistant Conversations.md");
    assert.deepEqual(convs.parents, ["Dream"]);
    for (const must of ["PERSON", "ASSISTANT", "cancelled", "OPENED", "not known"]) assert.ok(convs.docs!.includes(must), must);
    for (const c of [dream, convs]) assert.doesNotMatch(c.docs!, /hive|@<slug>|\bpod\b|pull request|knowledge_|graph_/i, `${c.name}: no deployment, no tool's name (the workflow says how a tool is called)`);
  });

  it("Dream says what happened is learned from too: a cause nobody named, events, goals, and how the tree is used", async () => {
    const docs = parseConceptFile("Dream.md", await readFile(join(STRUT_CONCEPTS.dir, "Dream.md"), "utf-8"), STRUT_CONCEPTS.prefix).docs!;
    assert.match(docs, /You learn only from what a person actually said and what actually\s+happened/);
    assert.match(docs, /What caused an error\s+is one[^]*A cause you would have to guess is not one/);
    assert.match(docs, /A lesson\s+nobody said has no words to record: it is the claim and the change, and the\s+Concept links the record it came from/);
    // Pages the dream writes, only where the tree has a place for them (any other tree is tended as before).
    assert.match(docs, /Where the tree has a `Recent Events` Concept/);
    assert.match(docs, /Where the tree has a `Goals`\s+Concept/);
    assert.match(docs, /A goal with no live work under it says so\s+on its own Concept, or is\s+folded into the goal it served/);
    // A goal is a person's to say, never one piece of work, and it links its work without retelling it (2026-12-24:
    // the first dreams of a server wrote a goal per feature, each with the state of a pull request that had moved on).
    assert.match(docs, /Write\s+one only when a person says what the work is for: work alone never makes\s+one/);
    assert.match(docs, /What one piece of work could finish\s+is work under a goal, not a goal/);
    assert.match(docs, /never retell it: how it stands is on its own record/);
    const goals = parseConceptFile("Goals.md", await readFile(join(MEMORY_CONCEPTS.dir, "Goals.md"), "utf-8"), MEMORY_CONCEPTS.prefix).docs!;
    assert.match(goals, /A goal is what the people here say the work is for\. It outlasts any one\s+piece of work/);
    assert.match(goals, /A goal links to the work under it and does not retell it/);
    assert.doesNotMatch(`${docs}\n${goals}`, /a handful|where it stands/, "no number of goals, and no state kept on one");
    assert.match(docs, /used on almost every turn belongs\s+directly under the\s+root/);
    // When a Concept goes, and when it does not.
    assert.match(docs, /what is still true in it moves there first\. What a person asked for\s+stays until a person says otherwise/);
    assert.match(docs, /its use says nothing of whether it is right, and is no reason for\s+it to go/);
    assert.ok(docs.length < 12000, `a page read whole on every dream (dream/workflow.yaml max: 12000): ${docs.length}`);
  });

  it("Dream embeds 5 Whys root-cause reasoning down to the five controllable levers and carries a Concept check for it", async () => {
    const dream = parseConceptFile("Dream.md", await readFile(join(STRUT_CONCEPTS.dir, "Dream.md"), "utf-8"), STRUT_CONCEPTS.prefix);
    const docs = dream.docs!;
    assert.match(docs, /## Find the root cause \(5 Whys\)/);
    assert.match(docs, /continuous \*\*5 Whys\*\* chain from the\s+observed symptom \(Why 1\) down to a controllable root artifact \(Why 5\)/);
    assert.match(docs, /Each Why must directly explain the previous Why/);
    for (const lever of ["**Concept text**", "**Raw prompt text**", "**Creating or modifying tools**", "**Workflows/struts**", "**Model choice**"]) {
      assert.ok(docs.includes(lever), `Dream.md names controllable lever ${lever}`);
    }
    assert.match(docs, /Only change the Concept tree when the chain lands on \*\*Concept text\*\*/);
    assert.match(docs, /name it as `stuck` with the controllable lever/);
    assert.equal(dream.claims?.length, 1, "Dream carries a seeded Concept check for 5 Whys root-cause reasoning");
    const checkText = dream.claims![0]!.text;
    for (const term of ["5 Whys", "Concept text", "raw prompt text", "creating or modifying tools", "workflows/struts", "model choice", "Why 1"]) {
      assert.ok(checkText.includes(term), `Dream Concept check mentions ${term}`);
    }
    const errors = parseConceptFile("Errors.md", await readFile(join(STRUT_CONCEPTS.dir, "Errors.md"), "utf-8"), STRUT_CONCEPTS.prefix);
    assert.match(errors.docs!, /Walk the 5 Whys chain from the reported error symptom/);
    for (const term of ["Concept text", "raw prompt text", "tools", "workflows/struts", "model choice"]) {
      assert.ok(errors.docs!.includes(term), `Errors.md mentions ${term}`);
    }
  });

  it("ships a source page under Dream for each kind of record strut keeps: the types it is made of, and what to look for in them", async () => {
    const files = (await readdir(STRUT_CONCEPTS.dir)).filter((f) => f.endsWith(".md"));
    const pages = await Promise.all(files.map(async (f) => parseConceptFile(f, await readFile(join(STRUT_CONCEPTS.dir, f), "utf-8"), STRUT_CONCEPTS.prefix)));
    const sources = pages.filter((c) => c.parents.includes("Dream"));
    assert.deepEqual(Object.fromEntries(sources.map((c) => [c.name, c.attributes["types"]])), {
      "App Use": ["Usage"],
      "Assistant Conversations": undefined,
      Errors: ["Error"],
      "Finished Work": ["StrutJob", "StrutArtifact", "StrutProposal"],
    }, "the conversations are read by their turns, not by a type");
    for (const c of sources.filter((x) => x.attributes["types"])) {
      assert.match(c.docs!, /^The material is /, `${c.name}: what the source is`);
      assert.match(c.docs!, /Look for /, `${c.name}: what to look for in it`);
      assert.ok(c.description && c.docs!.length < 1800, c.name);
      assert.doesNotMatch(`${c.description} ${c.docs}`, /hive|@<slug>|\bpod\b|workspace|\bbox\b|knowledge_|graph_|\bpages?\b/i, `${c.name}: names nothing one deployment or one agent has, and calls a Concept a Concept`);
    }
  });

  it("ships Personal and Organization, each a root of its own set, kept as shipped, and Goals and Recent Events under both", async () => {
    const read = async (set: ConceptSet) => Promise.all((await readdir(set.dir)).filter((f) => f.endsWith(".md")).sort().map(async (f) => parseConceptFile(f, await readFile(join(set.dir, f), "utf-8"), set.prefix)));
    const personal = await read(PERSONAL_CONCEPTS);
    const organization = await read(ORGANIZATION_CONCEPTS);
    const shared = await read(MEMORY_CONCEPTS);
    assert.deepEqual([personal, organization, shared].map((l) => l.map((c) => [c.name, c.parents])), [
      [["Personal", []]],
      [["Organization", []]],
      [["Goals", ["Personal", "Organization"]], ["Recent Events", ["Personal", "Organization"]]],
    ]);
    for (const root of [...personal, ...organization]) assert.ok(root.docs?.includes("PARENT_OF"), `${root.name} says how to walk it`);
    for (const c of [...personal, ...organization, ...shared]) {
      assert.ok(c.description, c.name);
      assert.ok(c.docs!.length < 1600, `${c.name}: a short page, the tree grows under it`);
      assert.match(c.docs!, /put back on every\s+start: write under\s+it, never on it\./, c.name);
      assert.doesNotMatch(`${c.description} ${c.docs}`, /hive|@<slug>|\bpod\b|workspace|\bbox\b|graph_|knowledge_/i, `${c.name}: names nothing one deployment or one agent has`);
    }
    for (const set of [PERSONAL_CONCEPTS, ORGANIZATION_CONCEPTS, MEMORY_CONCEPTS]) assert.equal(set.keepEdited, undefined, "the page is strut's; what is learned here is under it");
  });

  it("a host asks for one root: its sets and its name; none for neither, and both is refused", () => {
    assert.deepEqual(hostConcepts({ personal: true }), { sets: [STRUT_CONCEPTS, PERSONAL_CONCEPTS, MEMORY_CONCEPTS], root: "Personal" });
    assert.deepEqual(hostConcepts({ organization: true, personal: false }), { sets: [STRUT_CONCEPTS, ORGANIZATION_CONCEPTS, MEMORY_CONCEPTS], root: "Organization", dream: true });
    for (const none of [undefined, false, {}, { claims: false }] as const) assert.deepEqual(hostConcepts(none), { sets: [STRUT_CONCEPTS] });
    // Strut's own server asks for an organization's where its host names no root; a host that embeds strut asks for itself.
    for (const none of [undefined, {}, { personal: false }] as const) assert.deepEqual(serverConcepts(none, false), { ...none, organization: true });
    assert.deepEqual(serverConcepts({ claims: false }, false), { claims: false, organization: true });
    for (const said of [false, { personal: true }, { organization: true }, { organization: false }] as const) assert.equal(serverConcepts(said, false), said);
    assert.equal(serverConcepts(undefined, true), undefined, "one person's strut (STRUT_SOLO) is no organization");
    assert.throws(() => hostConcepts({ personal: true, organization: true }), /"personal" and "organization" are both true, and a server has one root/);
  });

  it("renders the builder's section: the page, its kinds, and how to open one", () => {
    const text = renderBuilderSystem({ name: "Workflow Builder", docs: "The notes.", children: [{ name: "Janitor", description: "Cleans up." }], more: true });
    assert.match(text, /^Knowledge on this server — the "Workflow Builder" Concept/);
    assert.ok(text.includes("The notes.") && text.includes("- Janitor — Cleans up.") && text.includes("… and more"));
    assert.ok(text.includes('graph_get({ node_type: "Concept", name: "<name>", children: "PARENT_OF" })'));
    assert.ok(!renderBuilderSystem({ name: "Workflow Builder", children: [] }).includes("Kinds recorded"));
    assert.ok(renderBuilderSystem({ name: "W", docs: "x".repeat(7000), children: [] }).includes(`${"x".repeat(6000)}…`), "docs are capped");
    const job = renderConceptSection({ name: "Job", children: [{ name: "Explore" }] }, "graph_graph_get");
    assert.ok(job.includes('graph_graph_get({ node_type: "Concept", name: "<name>", children: "PARENT_OF" })'), "the tool the agent calls");
    assert.ok(job.includes("- Explore\n"));
  });

  it("renders where a page sits and the names under each kind", () => {
    const page = {
      name: "App",
      docs: "The notes.",
      paths: [["Job", "Workflow Builder"], ["Recent Work"]],
      children: [{ name: "Game", description: "A game.", children: ["Chess", "Snake"], more: true }, { name: "Form" }],
    };
    const text = renderConceptSection(page, "graph_graph_get");
    assert.match(text, /^Knowledge on this server — the "App" Concept in this server's knowledge graph, under Job › Workflow Builder and under Recent Work\. These are/);
    assert.ok(text.includes("- Game — A game.\n  under it: Chess, Snake, …\n- Form\n"), text);
    assert.ok(text.includes("its own children (name + description, and the names under each)"), "says what opening one returns");
    assert.ok(renderConceptSection(page, "", { docs: false }).includes("under Job › Workflow Builder"), "the kinds alone say where they sit too");
    assert.equal(renderConceptSection(page, "", { frame: false }), `The notes.\n\n${renderConceptSection(page, "", { docs: false })}`, "an agent's rules: the docs unframed, then the pages under it as the kinds list");
  });

  it("a page strut ships is read from its file where there is no graph: by name through graph/graph-get, so context/concept renders it and the pages under it open the same way", async () => {
    const files = conceptFiles([STRUT_CONCEPTS]);
    const job = (await files.get("Job"))!;
    assert.equal(job.ref_id, "file:strut/concepts/Job.md", "the file's own ref, never a node's");
    assert.ok(job.docs!.includes("To record a new kind, add a child Concept here"));
    assert.deepEqual(job.parents, []);
    assert.ok(job.children.some((c) => c.name === "Plan" && c.description), "its kinds: the pages that name it as a parent");
    // Every page strut ships is in a tree: under a page it ships, or one of its
    // roots. A page in none is listed by no agent (`Packages`, 2026-12-04).
    const shipped = await Promise.all((await readdir(STRUT_CONCEPTS.dir)).filter((f) => f.endsWith(".md")).map(async (f) => parseConceptFile(f, await readFile(join(STRUT_CONCEPTS.dir, f), "utf-8"), "p/")));
    const shippedNames = new Set(shipped.map((c) => c.name));
    assert.deepEqual(shipped.filter((c) => !c.parents.length).map((c) => c.name).sort(), ["Dream", "Job", "Orchestrator", "Product Development", "Recent Work", "Workflow Language"], "the roots");
    for (const c of shipped) for (const p of c.parents) assert.ok(shippedNames.has(p), `${c.name}'s parent ${p} is a page strut ships`);
    assert.ok(job.children.some((c) => c.name === "Packages"), "Packages is a kind of job");
    assert.equal((await files.get("workflow builder"))!.name, "Workflow Builder", "by name as a Concept's key reads it: case and spaces ignored");
    assert.equal((await files.get(job.ref_id))!.name, "Job", "or by the ref a read gave");
    assert.equal(await files.get("Nope"), undefined);

    // graph/graph-get, no graph: the page in the step's own shape, with no connection attempt.
    const services = { conceptFiles: files };
    const get = (config: Record<string, unknown>) => graphGet.run(graphGet.input.parse(config), { services } as never) as Promise<Record<string, any>>;
    const read = await get({ node_type: "Concept", name: "Job", children: "PARENT_OF" });
    assert.deepEqual([read["ref_id"], read["node_type"], read["name"], read["source"]], [job.ref_id, "Concept", "Job", "file"]);
    assert.equal(read["properties"].docs, job.docs);
    assert.equal(read["properties"].description, "The kinds of work a job agent has a way to do here, and how to do each.");
    assert.deepEqual(read["children"].map((c: { name: string }) => c.name), job.children.map((c) => c.name));
    assert.ok(read["children"].every((c: { node_type: string; ref_id: string }) => c.node_type === "Concept" && c.ref_id.startsWith("file:")));
    assert.equal(read["edges"].PARENT_OF, job.children.length);
    assert.equal((await get({ node_type: "Concept", name: "Job" }))["children"], undefined, "no table of contents unless asked");
    const plan = await get({ ref_id: read["children"].find((c: { name: string }) => c.name === "Plan").ref_id });
    assert.deepEqual([plan["name"], plan["edges"]["<-PARENT_OF"]], ["Plan", 1], "a child opens by the ref the list gave");
    // Three levels and where a page sits, from the files strut ships.
    assert.deepEqual(read["children"].find((c: { name: string }) => c.name === "Workflow Builder").children, ["App"]);
    assert.deepEqual((await get({ node_type: "Concept", name: "Game", children: "PARENT_OF" }))["paths"], [["Job", "Workflow Builder", "App"]]);

    // context/concept: the same section a graph would give.
    const run = (config: Record<string, unknown>, sv: Record<string, unknown> = services) => conceptStep.run(conceptStep.input.parse(config), { services: sv } as never);
    const out = await run({ name: "Job", max: 12000 });
    assert.ok(out.text.startsWith('Knowledge on this server — the "Job" Concept'), out.text.slice(0, 80));
    assert.equal(out.listed, read["children"].length, "listed reports the count of PARENT_OF children");
    assert.ok(out.text.includes("The work is done when it is VERIFIED") && out.text.includes("To record a new kind, add a child Concept here"), "the page's docs, whole under the cap the job gives it");
    assert.ok(out.text.includes("- Browser — Looking at a site or a running app"), "its kinds");
    assert.ok(out.text.includes('graph_graph_get({ node_type: "Concept", name: "<name>"'), "opened with the same tool");
    assert.equal(accessedNodesOf(out)?.length ?? 0, 0, "no node was read");
    const rules = await run({ name: "Orchestrator", frame: false, max: 20000 });
    assert.match(rules.text, /^# Role & Persona\nYou are the user's assistant in one continuous conversation\./, "an agent's rules, as they are");
    // A brief carries the person's words, not a design of the assistant's: asked to make book status
    // "generic", Jamie wrote a plan job a spec of its own (a lifecycle each type configures, pay holds,
    // idle hints, a migration), and the plan and the PR built all of it (2026-11-25, strut#906).
    assert.match(rules.text, /The user's full request in their own words/);
    assert.match(rules.text, /Leave out anything the user did not ask for\./);
    assert.deepEqual(await run({ name: "Nope" }), { text: "" }, "a name strut does not ship: nothing, and no connection attempt");
    assert.deepEqual(await run({ name: "Job" }, {}), { text: "" }, "no files either: nothing");
  });

  it("context/concept with no name renders nothing, graph or not (a template naming no page)", async () => {
    assert.deepEqual(await conceptStep.run(conceptStep.input.parse({}), { services: {} } as never), { text: "" });
    assert.deepEqual(await conceptStep.run(conceptStep.input.parse({ name: undefined }), { services: { graph: {} } } as never), { text: "" });
  });

  it("renders the kinds alone (docs: false) for an agent that routes by them, with no opener when it has no tool, and nothing when there are no kinds", () => {
    const page = { name: "Job", docs: "The job agent's instructions.", children: [{ name: "Explore", description: "Finding out." }] };
    const kinds = renderConceptSection(page, "", { docs: false });
    assert.match(kinds, /^Knowledge on this server — the "Job" Concept/);
    assert.ok(kinds.includes("- Explore — Finding out."));
    assert.ok(!kinds.includes("The job agent's instructions.") && !kinds.includes("(no docs)"), "the page's docs are not for this reader");
    assert.ok(!kinds.includes("OPEN ITS CONCEPT") && !kinds.includes("node_type"), "no way to open a page is named");
    const opener = renderConceptSection(page, "graph_graph_get", { docs: false });
    assert.ok(opener.includes('A kind\'s Concept — graph_graph_get({ node_type: "Concept", name: "<name>", children: "PARENT_OF" })'), "with a tool, how to open one — never 'follow its convention'");
    assert.ok(!opener.includes("OPEN ITS CONCEPT FIRST"));
    assert.equal(renderConceptSection({ name: "Job", docs: "x", children: [] }, "", { docs: false }), "", "no kinds, nothing to route by");
    // A page that IS an agent's rules (`frame: false`): its docs as they are, up to `max`, then the
    // pages under it — this server's own, since the page's text comes from git — framed as its notes.
    assert.equal(renderConceptSection({ name: "Orchestrator", docs: "  You are an assistant.\n", children: [] }, "graph_graph_get", { frame: false }), "You are an assistant.");
    const ruled = renderConceptSection({ name: "Orchestrator", docs: "  You are an assistant.\n", children: [{ name: "Short replies", description: "Always: a sentence or two." }] }, "graph_graph_get", { frame: false });
    assert.ok(ruled.startsWith('You are an assistant.\n\nKnowledge on this server — the "Orchestrator" Concept'), ruled);
    assert.ok(ruled.includes("They add to the rules above and never replace them"), "framed as the server's notes");
    assert.ok(ruled.includes("- Short replies — Always: a sentence or two."));
    assert.ok(ruled.includes('graph_graph_get({ node_type: "Concept", name: "<name>", children: "PARENT_OF" })'), "and how to open one");
    assert.equal(renderConceptSection({ name: "Orchestrator", children: [] }, "graph_graph_get", { frame: false }), "", "no docs: nothing, so a prompt falls back to its own");
    assert.equal(renderConceptSection({ name: "O", docs: "x".repeat(7000), children: [] }, "", { frame: false, max: 20000 }).length, 7000, "the cap is the step's to raise");
    assert.equal(renderConceptSection({ name: "O", docs: "x".repeat(7000), children: [] }, "", { frame: false }), `${"x".repeat(6000)}…`);
    assert.ok(!renderConceptSection(page, "", { docs: true }).includes("OPEN ITS CONCEPT"), "with docs and no tool, the docs and the kinds, no opener");
  });
});

for (const tb of testBackends()) {
  describe(`seedConcepts (${tb.name})`, { skip: tb.skip }, () => {
    let b: GraphBackend;
    let dir: string;
    const set = (extra: Partial<ConceptSet> = {}): ConceptSet => ({ dir, prefix: "test/concepts/", ...extra });
    const page = (name: string, body: string, front: Record<string, string> = {}) => {
      const fm = Object.entries(front).map(([k, v]) => `${k}: ${v}`);
      return writeFile(join(dir, `${name}.md`), `${fm.length ? `---\n${fm.join("\n")}\n---\n` : ""}${body}\n`);
    };
    const props = async (ref_id: string) => (await b.tx((tx) => b.nodeEngine.readRaw(tx, ref_id)))!.props;
    const children = async (ref_id: string) => {
      const out = await b.tx((tx) => b.edgeEngine.liveEdgesOf(tx, ref_id, "PARENT_OF", true));
      return (out?.edges ?? []).map((e) => e.other).sort();
    };
    const concept = async (name: string, data: Record<string, unknown> = {}) => (await b.nodes.write({ type: "Concept", data: { name, ...data } })).ref_id;
    const byName = (outcomes: Awaited<ReturnType<typeof seedConcepts>>) => Object.fromEntries(outcomes.map((o) => [o.name, o]));

    before(async () => {
      b = await tb.open();
    });
    after(async () => {
      await tb.close(b);
    });
    beforeEach(async () => {
      await tb.wipe(b);
      if (b.kind === "neo4j") await seedStrutDomain(b);
      dir = await mkdtemp(join(tmpdir(), "strut-concepts-"));
    });
    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it("Goals and Recent Events attach under whichever root is seeded, with no warning for the other; with neither, each says so", async (t) => {
      const warned: string[] = [];
      t.mock.method(console, "warn", (...a: unknown[]) => void warned.push(a.map(String).join(" ")));
      const alone = byName(await seedConcepts(b, [MEMORY_CONCEPTS]));
      assert.deepEqual(warned.filter((w) => w.includes("no live Concept")).length, 4, "no root at all: every parent it names is missed");
      warned.length = 0;
      for (const [root, set] of [["Personal", PERSONAL_CONCEPTS], ["Organization", ORGANIZATION_CONCEPTS]] as const) {
        await tb.wipe(b);
        if (b.kind === "neo4j") await seedStrutDomain(b);
        for (const boot of ["first", "second"]) {
          const out = byName(await seedConcepts(b, [set, MEMORY_CONCEPTS]));
          assert.deepEqual(await children(out[root]!.ref_id!), [out["Goals"]!.ref_id!, out["Recent Events"]!.ref_id!].sort(), `${root}, ${boot} boot`);
        }
      }
      assert.deepEqual(warned, []);
      assert.equal(alone["Goals"]!.action, "create");
    });

    it("Goals and Recent Events never attach under a Concept a person made under a root's name, the root this server asked for included", async (t) => {
      const warned: string[] = [];
      t.mock.method(console, "warn", (...a: unknown[]) => void warned.push(a.map(String).join(" ")));
      const theirs = (await b.nodes.write({ type: "Concept", data: { name: "Organization", description: "Who we are", docs: "The charity we volunteer for." } }, "create")).ref_id;
      for (const boot of ["first", "second"]) {
        const out = byName(await seedConcepts(b, [PERSONAL_CONCEPTS, MEMORY_CONCEPTS]));
        assert.deepEqual(await children(out["Personal"]!.ref_id!), [out["Goals"]!.ref_id!, out["Recent Events"]!.ref_id!].sort(), `${boot} boot`);
        assert.deepEqual(await children(theirs), [], `${boot} boot: theirs has nothing under it`);
      }
      assert.deepEqual(warned, [], "a root this server does not seed is no news");
      // The root it asks for is theirs: skipped, so the two pages have no root of strut's to hang under.
      const out = byName(await seedConcepts(b, [ORGANIZATION_CONCEPTS, MEMORY_CONCEPTS]));
      assert.equal(out["Organization"]!.action, "skip");
      assert.deepEqual(await children(theirs), []);
      assert.ok(warned.some((w) => w.includes('no live Concept "Organization" to parent "Goals" under')), warned.join("\n"));
    });

    it("a server that changes roots moves Goals and Recent Events under the new one, and what a person wrote stays where it is", async () => {
      const personal = byName(await seedConcepts(b, [PERSONAL_CONCEPTS, MEMORY_CONCEPTS]));
      const [old, goals, events] = [personal["Personal"]!.ref_id!, personal["Goals"]!.ref_id!, personal["Recent Events"]!.ref_id!];
      /** When each of the two was put under a root, as its link there says. */
      const dated = async (root: string) => {
        const { edges } = (await b.tx((tx) => b.edgeEngine.liveEdgesOf(tx, root, "PARENT_OF", true)))!;
        return Object.fromEntries(edges.filter((e) => e.other === goals || e.other === events).map((e) => [e.other, Number(e.props["date_added_to_graph"] ?? e.props["created_at"])]));
      };
      const was = await dated(old);
      assert.equal(Object.values(was).filter((at) => at > 0).length, 2);
      await new Promise((r) => setTimeout(r, 5));
      const own = async (name: string, parent: string) => {
        const { ref_id } = await b.nodes.write({ type: "Concept", data: { name, docs: name } }, "create");
        await b.edges.write({ edge: "PARENT_OF", source_ref_id: parent, target_ref_id: ref_id });
        return ref_id;
      };
      const [routine, goal] = [await own("Morning routine", old), await own("Ship the store", goals)];
      // Goals also sits under a page a person made: theirs to keep.
      const work = (await b.nodes.write({ type: "Concept", data: { name: "Work", docs: "Mine." } }, "create")).ref_id;
      await b.edges.write({ edge: "PARENT_OF", source_ref_id: work, target_ref_id: goals });
      for (const boot of ["first", "second"]) {
        const out = byName(await seedConcepts(b, [ORGANIZATION_CONCEPTS, MEMORY_CONCEPTS]));
        assert.deepEqual([out["Goals"]!.ref_id, out["Recent Events"]!.ref_id], [goals, events], "the same two pages");
        assert.deepEqual(await children(out["Organization"]!.ref_id!), [goals, events].sort(), `${boot} boot`);
        assert.deepEqual(await children(old), [routine], `${boot} boot: the former root keeps what was written under it, and neither of the two`);
        assert.deepEqual([await children(goals), await children(work)], [[goal], [goals]]);
        assert.deepEqual(await dated(out["Organization"]!.ref_id!), was, `${boot} boot: under it since they were under the former one`);
      }
      const back = byName(await seedConcepts(b, [PERSONAL_CONCEPTS, MEMORY_CONCEPTS]));
      assert.deepEqual(await children(old), [routine, goals, events].sort(), "and back again");
      assert.equal(back["Organization"], undefined);
    });

    it("says when a package has a page under a name strut ships: its own is not seeded", async (t) => {
      const warned: string[] = [];
      t.mock.method(console, "warn", (...a: unknown[]) => void warned.push(a.map(String).join(" ")));
      await b.nodes.write({ type: "Concept", data: { name: "Organization", docs: "The CRM's organizations.", unique_source_id: "pkg/acme/crm/Organization.md@0123456789ab" } }, "create");
      const out = byName(await seedConcepts(b, [ORGANIZATION_CONCEPTS, MEMORY_CONCEPTS]));
      assert.equal(out["Organization"]!.action, "skip");
      assert.ok(warned.some((w) => w.includes("left 1 Concept(s) another seeder has") && w.includes("Organization (pkg/acme/crm/Organization.md)")), warned.join("\n"));
    });

    it("creates the pages and their tree, then keeps them; every boot puts a graph-side edit back to the file's text", async () => {
      await page("Root", "The root page.", { description: "The root." });
      await page("Child", "A kind.", { description: "One kind.", parent: "Root" });
      const first = byName(await seedConcepts(b, [set()]));
      assert.equal(first["Root"]!.action, "create");
      assert.equal(first["Child"]!.action, "create");
      const root = first["Root"]!.ref_id!;
      const child = first["Child"]!.ref_id!;
      assert.deepEqual(await children(root), [child]);
      const p = await props(root);
      assert.equal(p["docs"], "The root page.");
      assert.equal(p["description"], "The root.");
      assert.match(String(p["unique_source_id"]), /^test\/concepts\/Root\.md@[0-9a-f]{12}$/);

      const again = byName(await seedConcepts(b, [set()]));
      assert.deepEqual([again["Root"]!.action, again["Child"]!.action], ["keep", "keep"], "the file's text: nothing written");

      await b.nodes.update(root, { set: { docs: "Edited in the graph." } });
      const second = byName(await seedConcepts(b, [set()]));
      assert.deepEqual([second["Root"]!.action, second["Child"]!.action], ["update", "keep"]);
      assert.equal(second["Root"]!.ref_id, root, "same node");
      assert.equal((await props(root))["docs"], "The root page.", "a seed always matches git");
      assert.deepEqual(await children(root), [child], "the edge is merged, never duplicated");

      await page("Root", "The root page, revised.", { description: "The root." });
      const third = byName(await seedConcepts(b, [set()]));
      assert.equal(third["Root"]!.action, "update");
      assert.equal(third["Root"]!.ref_id, root, "same node");
      assert.equal((await props(root))["docs"], "The root page, revised.");
    });

    it("writes a new-form page's attributes and a PARENT_OF from each parent, leaves out what the graph does not declare, and keeps every edge it declares", async () => {
      await page("Root", "r");
      await page("Other", "o");
      await writeFile(join(dir, "task.md"), "---\nname: acme/task\nrepo: acme/task\njurisdiction: Delaware\nparents:\n  - Other\n  - Root\n---\nThe task.\n");
      const out = byName(await seedConcepts(b, [set()]));
      assert.deepEqual([out["acme/task"]!.action, out["acme/task"]!.file], ["create", "task.md"]);
      const task = out["acme/task"]!.ref_id!;
      const p = await props(task);
      assert.deepEqual([p["name"], p["repo"], p["jurisdiction"] ?? null, p["docs"]], ["acme/task", "acme/task", null, "The task."]);
      assert.match(String(p["unique_source_id"]), /^test\/concepts\/task\.md@/);
      assert.deepEqual(await children(out["Root"]!.ref_id!), [task]);
      assert.deepEqual(await children(out["Other"]!.ref_id!), [task]);

      const again = byName(await seedConcepts(b, [set()]));
      assert.equal(again["acme/task"]!.action, "keep", "what the graph does not declare is no edit");
      assert.deepEqual(await children(out["Root"]!.ref_id!), [task], "both declared edges kept");
      assert.deepEqual(await children(out["Other"]!.ref_id!), [task]);
      await b.nodes.update(task, { set: { repo: "acme/other" } });
      assert.equal(byName(await seedConcepts(b, [set()]))["acme/task"]!.action, "update");
      assert.equal((await props(task))["repo"], "acme/task", "a seed always matches git");
    });

    it("brings back a deleted page of its own, and leaves a person's page alone while parenting under it", async () => {
      await page("Root", "The root page.");
      const root = byName(await seedConcepts(b, [set()]))["Root"]!.ref_id!;
      assert.ok(await b.nodeEngine.softDelete(root, b.namespace, { type: "Concept" }));
      assert.ok((await props(root))["deleted_at"] != null);
      assert.equal(byName(await seedConcepts(b, [set()]))["Root"]!.action, "update");
      assert.equal((await props(root))["deleted_at"] ?? null, null, "restored in place");

      const theirs = await concept("Theirs", { docs: "A person wrote this." });
      await page("Theirs", "The file's version.");
      await page("Under", "Hangs under a person's page.", { parent: "Theirs" });
      const out = byName(await seedConcepts(b, [set()]));
      assert.equal(out["Theirs"]!.action, "skip");
      assert.equal((await props(theirs))["docs"], "A person wrote this.");
      assert.equal((await props(theirs))["unique_source_id"] ?? null, null);
      assert.deepEqual(await children(theirs), [out["Under"]!.ref_id]);
    });

    it("takes a page made here whose text a file now ships: the same node, stamped and parented", async () => {
      await page("Root", "r");
      const root = byName(await seedConcepts(b, [set()]))["Root"]!.ref_id!;
      const mine = await concept("Mine", { description: "Mine.", docs: "Written here." });
      await page("Mine", "Written here.", { description: "Mine.", parent: "Root" });
      const out = byName(await seedConcepts(b, [set()]))["Mine"]!;
      assert.deepEqual([out.action, out.ref_id], ["update", mine], "the same node");
      assert.equal((await props(mine))["docs"], "Written here.");
      assert.match(String((await props(mine))["unique_source_id"]), /^test\/concepts\/Mine\.md@[0-9a-f]{12}$/);
      assert.deepEqual(await children(root), [mine], "under the parent its file names");
      assert.equal(byName(await seedConcepts(b, [set()]))["Mine"]!.action, "keep", "the next seed keeps it");
    });

    it("takes over a page made here once it carries the set's stamp: left as it is until its file ships, then the same node takes the file's text", async () => {
      // How a server hands a page it made (from a proposal) to the strut that later ships it: its stamp set before the deploy.
      await page("Root", "r");
      const root = byName(await seedConcepts(b, [set()]))["Root"]!.ref_id!;
      const mine = await concept("Mine", { docs: "Written here." });
      await b.edges.write({ edge: "PARENT_OF", source_ref_id: root, target_ref_id: mine });
      await b.nodes.update(mine, { set: { unique_source_id: "test/concepts/Mine.md@000000000000" } });
      assert.equal(byName(await seedConcepts(b, [set()]))["Mine"], undefined, "no file yet: a boot reads nothing of it");
      assert.equal((await props(mine))["docs"], "Written here.");
      assert.deepEqual(await children(root), [mine], "its edge under a page of the set stays");
      await page("Mine", "Shipped.", { parent: "Root" });
      const out = byName(await seedConcepts(b, [set()]))["Mine"]!;
      assert.deepEqual([out.action, out.ref_id], ["update", mine], "the same node");
      assert.equal((await props(mine))["docs"], "Shipped.");
      assert.match(String((await props(mine))["unique_source_id"]), /^test\/concepts\/Mine\.md@[0-9a-f]{12}$/);
      assert.deepEqual(await children(root), [mine]);
    });

    it("counts a legacy stamp as its own: the same text kept as it is, a changed one taken over", async () => {
      const text = "---\ndescription: Same.\n---\nSame text.\n";
      await writeFile(join(dir, "Same.md"), text);
      await page("Moved", "New text.");
      const same = await concept("Same", { description: "Same.", docs: "Same text.", unique_source_id: stampOf("Same.md", text, "old/") });
      const moved = await concept("Moved", { docs: "Old text.", unique_source_id: "old/Moved.md@000000000000" });
      const out = byName(await seedConcepts(b, [set({ legacyPrefixes: ["old/"] })]));
      assert.equal(out["Same"]!.action, "keep");
      assert.equal((await props(same))["unique_source_id"], stampOf("Same.md", text, "old/"), "nothing written");
      assert.equal(out["Moved"]!.action, "update");
      assert.equal(out["Moved"]!.ref_id, moved);
      assert.equal((await props(moved))["docs"], "New text.");
      assert.match(String((await props(moved))["unique_source_id"]), /^test\/concepts\/Moved\.md@/);
    });

    it("removes a PARENT_OF between its own pages that no file declares, and no other", async () => {
      await page("Root", "r");
      await page("Child", "c", { parent: "Root" });
      await page("Loose", "l");
      const out = byName(await seedConcepts(b, [set()]));
      const [root, child, loose] = [out["Root"]!.ref_id!, out["Child"]!.ref_id!, out["Loose"]!.ref_id!];
      const foreign = await concept("Foreign");
      await b.edges.write({ edge: "PARENT_OF", source_ref_id: root, target_ref_id: loose });
      await b.edges.write({ edge: "PARENT_OF", source_ref_id: root, target_ref_id: foreign });
      await seedConcepts(b, [set()]);
      assert.deepEqual(await children(root), [child, foreign].sort());
    });

    it("a page whose file names another parent is moved: its new link is dated as the one it leaves", async () => {
      await page("Root", "r");
      await page("Other", "o");
      await page("Child", "c", { parent: "Root" });
      const out = byName(await seedConcepts(b, [set()]));
      const made = async (ref_id: string) => {
        const at = (await b.tx((tx) => b.edgeEngine.liveEdgesOf(tx, ref_id, "PARENT_OF", true)))!.edges.map((e) => e.props["date_added_to_graph"] ?? e.props["created_at"]);
        return at.map((x) => typeof x === "number" && x);
      };
      const [root, other] = [out["Root"]!.ref_id!, out["Other"]!.ref_id!];
      const was = await made(root);
      assert.equal(was.length, 1);
      await new Promise((r) => setTimeout(r, 5));
      await page("Child", "c", { parent: "Other" });
      await seedConcepts(b, [set()]);
      assert.deepEqual([await made(root), await made(other)], [[], was]);
    });

    it("retires a file's page only while it still carries that file's stamp", async () => {
      await page("Old", "o");
      await page("Taken", "t");
      const out = byName(await seedConcepts(b, [set()]));
      await b.nodes.update(out["Taken"]!.ref_id!, { remove: ["unique_source_id"] });
      await rm(join(dir, "Old.md"));
      await rm(join(dir, "Taken.md"));
      await seedConcepts(b, [set({ retired: ["Old.md", "Taken.md"] })]);
      assert.ok((await props(out["Old"]!.ref_id!))["deleted_at"] != null);
      assert.equal((await props(out["Taken"]!.ref_id!))["deleted_at"] ?? null, null);
    });

    it("the `Workflow Build` page an earlier strut seeded under Job goes at the next boot", async () => {
      await seedConcepts(b, [STRUT_CONCEPTS]);
      // What strut shipped until the orchestrator read both roots: the
      // builder's entry under Job, under strut's own stamp.
      await page("Workflow Build", "A builder job.", { description: "Build a WORKFLOW.", parent: "Job" });
      const old = byName(await seedConcepts(b, [set({ prefix: STRUT_CONCEPTS.prefix })]))["Workflow Build"]!;
      assert.equal(old.action, "create");
      const strut = byName(await seedConcepts(b, [STRUT_CONCEPTS]));
      assert.ok((await props(old.ref_id!))["deleted_at"] != null, "retired");
      assert.deepEqual(await children(strut["Job"]!.ref_id!), [strut["Artifact Design Style"]!.ref_id!, strut["Browser"]!.ref_id!, strut["Journey Tests"]!.ref_id!, strut["Packages"]!.ref_id!, strut["Plan"]!.ref_id!, strut["Problems Found"]!.ref_id!, strut["Requirements First"]!.ref_id!, strut["Testing a Page Change"]!.ref_id!, strut["Workflow Builder"]!.ref_id!].sort(), "Job keeps only what strut ships under it: Artifact Design Style, Browser, Journey Tests, Packages, Plan, Problems Found, Requirements First, Testing a Page Change and Workflow Builder, since Job App went too");
    });

    it("the `Job App` page an earlier strut seeded under Job goes at the next boot", async () => {
      await page("Job App", "Hand over an app.", { description: "Hand over an interactive app as a deliverable.", parent: "Job" });
      const old = byName(await seedConcepts(b, [set({ prefix: STRUT_CONCEPTS.prefix })]))["Job App"]!;
      assert.equal(old.action, "create");
      const strut = byName(await seedConcepts(b, [STRUT_CONCEPTS]));
      assert.ok((await props(old.ref_id!))["deleted_at"] != null, "retired");
      assert.deepEqual(await children(strut["Job"]!.ref_id!), [strut["Artifact Design Style"]!.ref_id!, strut["Browser"]!.ref_id!, strut["Journey Tests"]!.ref_id!, strut["Packages"]!.ref_id!, strut["Plan"]!.ref_id!, strut["Problems Found"]!.ref_id!, strut["Requirements First"]!.ref_id!, strut["Testing a Page Change"]!.ref_id!, strut["Workflow Builder"]!.ref_id!].sort(), "Artifact Design Style, Browser, Journey Tests, Packages, Plan, Problems Found, Requirements First, Testing a Page Change and Workflow Builder, the Concepts strut ships under Job");
    });

    it("the `HTML Artifact Design Style` Concept an earlier strut seeded under Job goes at the next boot", async () => {
      await page("HTML Artifact Design Style", "Old style.", { description: "Old description.", parent: "Job" });
      const old = byName(await seedConcepts(b, [set({ prefix: STRUT_CONCEPTS.prefix })]))["HTML Artifact Design Style"]!;
      assert.equal(old.action, "create");
      const strut = byName(await seedConcepts(b, [STRUT_CONCEPTS]));
      assert.ok((await props(old.ref_id!))["deleted_at"] != null, "retired");
      assert.equal(strut["HTML Artifact Design Style"], undefined, "HTML Artifact Design Style is no longer seeded");
      assert.deepEqual(await children(strut["Job"]!.ref_id!), [strut["Artifact Design Style"]!.ref_id!, strut["Browser"]!.ref_id!, strut["Journey Tests"]!.ref_id!, strut["Packages"]!.ref_id!, strut["Plan"]!.ref_id!, strut["Problems Found"]!.ref_id!, strut["Requirements First"]!.ref_id!, strut["Testing a Page Change"]!.ref_id!, strut["Workflow Builder"]!.ref_id!].sort(), "Job keeps only the nine Concepts strut ships under it");
    });

    it("strut's pages seed, a host's page hangs under one, and the builder's section reads them", async () => {
      const strut = byName(await seedConcepts(b, [STRUT_CONCEPTS]));
      assert.deepEqual(
        [strut["Workflow Builder"]!.action, strut["Job"]!.action, strut["App"]!.action],
        ["create", "create", "create"],
      );
      assert.equal(strut["Job App"], undefined, "no job side of an app ships");
      assert.deepEqual(await children(strut["Job"]!.ref_id!), [strut["Artifact Design Style"]!.ref_id!, strut["Browser"]!.ref_id!, strut["Journey Tests"]!.ref_id!, strut["Packages"]!.ref_id!, strut["Plan"]!.ref_id!, strut["Problems Found"]!.ref_id!, strut["Requirements First"]!.ref_id!, strut["Testing a Page Change"]!.ref_id!, strut["Workflow Builder"]!.ref_id!].sort(), "strut ships nine Concepts under Job: Artifact Design Style, Browser, Journey Tests, Packages, Plan, Problems Found, Requirements First, Testing a Page Change and Workflow Builder; a deployment grows that tree");
      await page("Janitor", "How a janitor is built here.", { description: "Cleans something up.", parent: "Workflow Builder" });
      const host = byName(await seedConcepts(b, [set()]));
      const wb = strut["Workflow Builder"]!.ref_id!;
      // Under Workflow Builder: strut's own App page, and the host's Janitor.
      const under = [strut["App"]!.ref_id!, host["Janitor"]!.ref_id!].sort();
      assert.deepEqual(await children(wb), under);
      const again = byName(await seedConcepts(b, [STRUT_CONCEPTS]));
      assert.deepEqual([again["Workflow Builder"]!.action, again["Job"]!.action, again["App"]!.action], ["keep", "keep", "keep"]);
      assert.deepEqual(await children(wb), under, "a page another call owns is not strut's to unlink");

      const text = await builderSystem({ graph: b, registry: await createRegistry([]), services: { graph: b } });
      assert.ok(text?.startsWith('Knowledge on this server — the "Workflow Builder" Concept'), text);
      assert.ok(text!.includes("To record a new kind, add a child Concept here"));
      assert.ok(text!.includes("- Janitor — Cleans something up."));
      assert.ok(text!.includes("- App — An APP — a front-end project"), "strut's own kind is listed");
      assert.equal(await builderSystem({ registry: await createRegistry([]), services: {} }), undefined, "no graph, no section");
    });

    it("context/concept renders a page and the kinds under it for an agent's prompt, reports the page it read, and is empty without one", async () => {
      const strut = byName(await seedConcepts(b, [STRUT_CONCEPTS]));
      await page("Explore", "How to explore here.", { description: "Finding out how something works.", parent: "Job" });
      await seedConcepts(b, [set()]);
      const run = (config: Record<string, unknown>, services: Record<string, unknown> = { graph: b }) =>
        conceptStep.run(conceptStep.input.parse(config), { services } as never);

      const out = await run({ name: "Job", max: 12000 }); // the job workflow's own read: the page is its agent's whole instructions
      assert.ok(out.text.startsWith('Knowledge on this server — the "Job" Concept'), out.text);
      assert.ok(out.text.includes("To record a new kind, add a child Concept here"), "the page's docs");
      assert.ok(out.text.includes("- Explore — Finding out how something works."), "its kinds");
      assert.ok(out.text.includes('graph_graph_get({ node_type: "Concept", name: "<name>"'), "opened with the agent's name for graph-get");
      assert.deepEqual(accessedNodesOf(out)?.map((n) => n.ref_id), [strut["Job"]!.ref_id], "the page it read, never its children");

      const kinds = await run({ name: "Job", docs: false, tool: "" });
      assert.ok(kinds.text.includes("- Explore — Finding out how something works.") && !kinds.text.includes("To record a new kind"), "docs: false — the kinds alone, the orchestrator's read");
      assert.ok(!kinds.text.includes("Job App"), "no third way to an app in the orchestrator's list");
      const builds = await run({ name: "Workflow Builder", docs: false, tool: "" });
      assert.ok(builds.text.includes("- App — An APP") && !builds.text.includes("To record a new kind"), "the builder's kinds, the orchestrator's second list");
      assert.ok(!out.text.includes("Job App"), "nor in the job agent's");
      assert.ok(!kinds.text.includes("graph_graph_get"), "no tool, no opener");
      const appKinds = await run({ name: "App", docs: false, tool: "" });
      assert.ok(appKinds.text.includes("- Game — A GAME"), "a game is a kind of app: the builder finds its page under App");
      assert.deepEqual(await run({ name: "Game", docs: false }), { text: "" }, "no kinds under it, nothing");
      assert.deepEqual(await run({ name: "Nope" }), { text: "" }, "no such page");
      assert.deepEqual(await run({ name: "Job" }, {}), { text: "" }, "no graph");
      // A page strut ships that this graph does not hold is still its file;
      // one the graph holds is the graph's, whatever the file says.
      await page("Loner", "Shipped, never seeded here.", { description: "Only in the files." });
      await page("Job", "THE FILE'S JOB PAGE.", { description: "The file's." });
      const files = conceptFiles([set()]);
      assert.deepEqual(await run({ name: "Loner", frame: false }, { graph: b, conceptFiles: files }), { text: "Shipped, never seeded here." });
      const live = await run({ name: "Job", max: 12000 }, { graph: b, conceptFiles: files });
      assert.ok(live.text.includes("To record a new kind, add a child Concept here") && !live.text.includes("THE FILE'S JOB PAGE"), "the graph's page wins");
      assert.deepEqual(accessedNodesOf(live)?.map((n) => n.ref_id), [strut["Job"]!.ref_id]);
      const viaRegistry = await runSingleStep("context/concept", await createRegistry([]), { graph: b }, { config: { name: "Job", tool: "graph_get" } });
      assert.ok((viaRegistry.output as { text: string }).text.includes('graph_get({ node_type: "Concept"'), "discovered as a lib step");
    });

    it("graph-get with children reads three levels — the page, its children, the names under each — and where the page sits; its files read the same", async () => {
      await page("Root", "The root.");
      await page("Mid", "A kind.", { description: "In the middle.", parent: "Root" });
      await page("Other", "Another kind.", { parent: "Root" });
      await page("Leaf", "Under two.", { name: "Leaf", description: "Low down.", parents: '["Other", "Mid"]' });
      for (let i = 0; i < 11; i++) await page(`n${i}`, "A note.", { name: `"Note ${String(i).padStart(2, "0")}"`, parents: '["Leaf"]' });
      // A cycle: the climb stops at a page already on its path.
      await page("Ying", "Ying.", { parent: "Yang" });
      await page("Yang", "Yang.", { parent: "Ying" });
      await page("Lost", "Under the cycle.", { parent: "Ying" });
      // Deeper than a path is long: its top is cut.
      for (let i = 0; i < 12; i++) await page(`d${i}`, "Deep.", { name: `"Deep ${String(i).padStart(2, "0")}"`, ...(i ? { parents: `["Deep ${String(i - 1).padStart(2, "0")}"]` } : {}) });
      const seeded = byName(await seedConcepts(b, [set()]));
      const files = conceptFiles([set()]);

      for (const services of [{ graph: b }, { conceptFiles: files }]) {
        const from = services.graph ? "graph" : "files";
        const get = (name: string) => graphGet.run(graphGet.input.parse({ node_type: "Concept", name, children: "PARENT_OF" }), { services } as never) as Promise<Record<string, any>>;
        const levels = (read: Record<string, any>) => read["children"].map((c: Record<string, unknown>) => [c["name"], c["children"], c["children_truncated"]]);

        const root = await get("Root");
        assert.equal(root["paths"], undefined, `${from}: a root sits under nothing`);
        assert.deepEqual(levels(root), [["Mid", ["Leaf"], undefined], ["Other", ["Leaf"], undefined]], `${from}: each child with the names under it`);
        const mid = await get("Mid");
        assert.deepEqual(mid["paths"], [["Root"]], from);
        const notes = Array.from({ length: 10 }, (_, i) => `Note ${String(i).padStart(2, "0")}`);
        assert.deepEqual(levels(mid), [["Leaf", notes, true]], `${from}: ten names, then more`);
        assert.equal(mid["children"][0].description, "Low down.");
        const leaf = await get("Leaf");
        assert.deepEqual(leaf["paths"], [["Root", "Mid"], ["Root", "Other"]], `${from}: one path per page above it, by name`);
        assert.ok(leaf["children"].length === 11 && leaf["children"].every((c: Record<string, unknown>) => !("children" in c)), `${from}: a child with nothing under it carries no list`);
        assert.deepEqual((await get("Lost"))["paths"], [["Yang", "Ying"]], `${from}: a cycle ends the climb`);
        assert.deepEqual((await get("Deep 11"))["paths"], [["…", ...Array.from({ length: 10 }, (_, i) => `Deep ${String(i + 1).padStart(2, "0")}`)]], `${from}: cut at ten names`);
        assert.equal((await graphGet.run(graphGet.input.parse({ node_type: "Concept", name: "Leaf" }), { services } as never) as Record<string, unknown>)["paths"], undefined, `${from}: only with children`);

        // context/concept: the same three levels, and where the page sits.
        const out = await conceptStep.run(conceptStep.input.parse({ name: "Mid" }), { services } as never);
        assert.ok(out.text.startsWith(`Knowledge on this server — the "Mid" Concept in this server's knowledge graph, under Root. `), out.text);
        assert.ok(out.text.includes(`- Leaf — Low down.\n  under it: ${notes.join(", ")}, …\n`), out.text);
        if (services.graph) assert.deepEqual(accessedNodesOf(out)?.map((n) => n.ref_id), [seeded["Mid"]!.ref_id], "the page it read, never what it names");
      }
    });

    it("a tree of hundreds of pages is read and written in a few batches, not a round trip per page, and says how far it is", async () => {
      // Root → 20 areas → 280 pages, every tenth under two areas.
      await page("Root", "The root.");
      for (let a = 0; a < 20; a++) await page(`Area ${a}`, `Area ${a}.`, { parent: "Root" });
      for (let i = 0; i < 280; i++) {
        const parents = i % 10 === 0 ? `["Area ${i % 20}", "Area ${(i + 1) % 20}"]` : `["Area ${i % 20}"]`;
        await page(`p${i}`, `Page ${i}.`, { name: `"Page ${i}"`, parents });
      }
      const calls: Record<string, number> = {};
      const count = <T extends object>(obj: T, method: keyof T & string) => {
        const f = (obj[method] as (...a: unknown[]) => unknown).bind(obj);
        (obj as Record<string, unknown>)[method] = (...a: unknown[]) => ((calls[method] = (calls[method] ?? 0) + 1), f(...a));
        return () => ((obj as Record<string, unknown>)[method] = f);
      };
      const undo = [count(b.nodes, "write"), count(b.nodes, "writeMany"), count(b.edges, "write"), count(b.edges, "writeMany"), count(b, "tx")];
      const seen: string[] = [];
      try {
        const first = await seedConcepts(b, [set()], { progress: (p) => seen.push(`${p.phase} ${p.done}/${p.total}`) });
        assert.equal(first.length, 301);
        assert.ok(first.every((o) => o.action === "create"), JSON.stringify(first.find((o) => o.action !== "create")));
        assert.deepEqual(calls, { writeMany: 4, tx: 4 }, "two node batches, two edge batches; the reads: the names, the parents' edges");
        assert.deepEqual(seen, ["pages 0/301", "pages 250/301", "pages 301/301", "edges 250/328", "edges 328/328"]);
        const ref = (name: string) => byName(first)[name]!.ref_id!;
        assert.equal((await children(ref("Root"))).length, 20);
        const underArea1 = Array.from({ length: 280 }, (_, i) => i).filter((i) => i % 20 === 1 || (i % 10 === 0 && (i + 1) % 20 === 1));
        assert.deepEqual(await children(ref("Area 1")), underArea1.map((i) => ref(`Page ${i}`)).sort());
        for (const k of Object.keys(calls)) delete calls[k];
        seen.length = 0;
        // Again: everything kept, nothing written.
        const again = await seedConcepts(b, [set()], { progress: (p) => seen.push(`${p.phase} ${p.done}/${p.total}`) });
        assert.ok(again.every((o) => o.action === "keep"));
        assert.deepEqual(calls, { tx: 4 }, "the names and the parents' edges, two reads each; no write");
        assert.deepEqual(seen, ["pages 301/301"]);
      } finally {
        for (const u of undo) u();
      }
    });
  });
}

// createStrut on a graph: the pages at boot, the builder's prompt from them.
const ladybug = testBackends().find((t) => t.kind === "ladybug")!;
describe("createStrut with a graph", { skip: ladybug.skip }, () => {
  let b: GraphBackend;
  let workspaceDir: string;
  // A turn's memory is picked by a decision model where one is in reach: never here.
  const DECIDERS = ["GOOGLE_API_KEY", "TYPESAFE_AI_API_KEY"];
  const ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", ...DECIDERS];
  let saved: Record<string, string | undefined> = {};
  before(async () => {
    b = await ladybug.open();
  });
  after(async () => {
    await ladybug.close(b);
  });
  beforeEach(async () => {
    await ladybug.wipe(b);
    workspaceDir = await mkdtemp(join(tmpdir(), "strut-concepts-ws-"));
    saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    for (const k of DECIDERS) delete process.env[k];
  });
  afterEach(async () => {
    await rm(workspaceDir, { recursive: true, force: true });
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k]!;
    }
  });
  let chats = new MemoryChatStore();
  const make = (extra: Partial<Parameters<typeof createStrut>[0]> = {}) => {
    chats = new MemoryChatStore();
    return createStrut({ workspace: new WorkspaceManager(workspaceDir), graph: b, store: new MemoryRunStore(), chatStore: chats, serveUi: false, scheduler: false, ...extra });
  };
  // namesLike answers nothing for an empty query: every name here has an "a" or an "o".
  // Every page's name has one of these letters (Requirements First, an e alone).
  const names = async () => [...new Set((await Promise.all(["a", "e", "o"].map((l) => b.reader.namesLike("Concept", l, 50)))).flat().map((n) => n.name))].sort();

  it("a job adds a page as a proposal that carries the job and its person; nothing is written until they accept", async () => {
    type Tool = { execute: (input: unknown) => Promise<unknown> };
    const out: Record<string, unknown> = {};
    // Stands in for the core `agent` step: builds its tools from the seeded
    // job's grants and approvals as the step does, then calls them the way
    // a model would.
    const fakeAgent = defineStep({
      type: "agent",
      input: z.object({ agentTools: z.array(z.string()), approve: z.array(z.string()) }).passthrough(),
      output: z.any(),
      async run(cfg, ctx) {
        const tools = buildRegistryTools(cfg.agentTools, ctx.registry, ctx, (d: unknown) => d, { approve: new Set(cfg.approve), session: ctx.job }) as Record<string, Tool>;
        out["held"] = Object.keys(tools).filter((k) => k.startsWith("knowledge_")).sort();
        const job = (await tools["graph_graph_get"]!.execute({ node_type: "Concept", name: "Job" })) as { ref_id: string };
        out["add"] = await tools["knowledge_add_page"]!.execute({
          source_ref_id: job.ref_id,
          edge_type: "PARENT_OF",
          target_type: "Concept",
          target_data: { name: "Release Notes", description: "Writing a release's notes.", docs: "Keep them short." },
        });
        return { result: "ok", object: { text: "ok", artifacts: [] }, steps: 1, usage: {}, cost: 0 };
      },
    });
    const strut = await make({ registry: await createRegistry([fakeAgent]), views: false, jamie: false, knowledge: false, earnings: false });
    const page = async () => (await names()).includes("Release Notes");
    const run = await strut.run("job", { prompt: "Record a kind for release notes." }, { job: "job-pages", actor: "ann" });
    assert.equal(run.status, "success", JSON.stringify(run.error));
    // The two steps a page is changed with, and the ones a change to it is
    // tested with, and a trial of a task set on branches (they spend only a
    // budget the person gave): never the dream's sealed writers, nor what
    // only an admin's page may call.
    assert.deepEqual(out["held"], ["knowledge_add_check", "knowledge_add_page", "knowledge_cases", "knowledge_checks", "knowledge_edit_page", "knowledge_sample", "knowledge_test", "knowledge_test_result", "knowledge_trial", "knowledge_trials"]);
    assert.equal(await page(), false, "a proposal: nothing is written by the call");

    const listed = (await (await strut.app.request("/proposals?status=pending")).json()) as { proposals: Array<{ id: string; step: string; title: string; by: { job?: string; actor?: string } }> };
    assert.equal(listed.proposals[0]?.title, "Add Concept: Release Notes", "the card names the page, in the person's words");
    assert.deepEqual(listed.proposals.map((p) => [p.step, p.by.job, p.by.actor]), [["knowledge/add-page", "job-pages", "ann"]], "the card is the job's and the person's, so their conversation shows it");

    const decided = await strut.app.request(`/proposals/${listed.proposals[0]!.id}/decide`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "accept" }) });
    assert.equal(decided.status, 200, await decided.clone().text());
    assert.equal(await page(), true, "accepted: the page is in the tree");
  });

  it("a job proposes a node type for the person's domain, and add-page adds pages alone: an Airport there is refused", async () => {
    type Tool = { execute: (input: unknown) => Promise<unknown> };
    const out: Record<string, { status?: string; note?: string }> = {};
    const fakeAgent = defineStep({
      type: "agent",
      input: z.object({ agentTools: z.array(z.string()), approve: z.array(z.string()) }).passthrough(),
      output: z.any(),
      async run(cfg, ctx) {
        const tools = buildRegistryTools(cfg.agentTools, ctx.registry, ctx, (d: unknown) => d, { approve: new Set(cfg.approve), session: ctx.job }) as Record<string, Tool>;
        const job = (await tools["graph_graph_get"]!.execute({ node_type: "Concept", name: "Job" })) as { ref_id: string };
        const under = { source_ref_id: job.ref_id, edge_type: "PARENT_OF" };
        out["airport"] = (await tools["knowledge_add_page"]!.execute({ ...under, target_type: "Airport", target_data: { name: "SFO" } })) as never;
        out["link"] = (await tools["knowledge_add_page"]!.execute({ ...under, edge_type: "RELATES_TO", target_type: "Concept", target_data: { name: "Flights" } })) as never;
        out["type"] = (await tools["graph_create_schema"]!.execute({ type: "Airport", attributes: { code: "string", city: "?string" }, key_spec: "code", type_description: "An airport, by its code." })) as never;
        return { result: "ok", object: { text: "ok", artifacts: [] }, steps: 1, usage: {}, cost: 0 };
      },
    });
    const strut = await make({ registry: await createRegistry([fakeAgent]), views: false, jamie: false, knowledge: false, earnings: false });
    const run = await strut.run("job", { prompt: "Keep track of airports." }, { job: "job-types", actor: "ann" });
    assert.equal(run.status, "success", JSON.stringify(run.error));
    // add-page: a page, a Concept under a Concept by PARENT_OF, and nothing else; refused before any card.
    assert.equal(out["airport"]?.status, "refused");
    assert.match(out["airport"]!.note!, /a Concept under a Concept by PARENT_OF, and the page's type is Airport\. Other nodes and links go in through a workflow's graph\/\* steps\./);
    assert.equal(out["link"]?.status, "refused");
    assert.match(out["link"]!.note!, /the link is RELATES_TO/);
    assert.equal(await b.schemas.schema("Airport"), null, "a proposal: no type until the person accepts");

    const listed = (await (await strut.app.request("/proposals?status=pending")).json()) as { proposals: Array<{ id: string; step: string; title: string; by: { job?: string; actor?: string } }> };
    assert.deepEqual(listed.proposals.map((p) => [p.step, p.title, p.by.job, p.by.actor]), [["graph/create-schema", "Add node type: Airport", "job-types", "ann"]], "one card, the type's; the refused calls proposed nothing");
    const decided = await strut.app.request(`/proposals/${listed.proposals[0]!.id}/decide`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "accept" }) });
    assert.equal(decided.status, 200, await decided.clone().text());
    b.schemas.invalidate();
    assert.ok(await b.schemas.schema("Airport"), "accepted: the type is in the ontology");

    // An instance of it is ordinary data now, as a workflow's graph/create-node writes it.
    const res = await strut.app.request("/steps/graph/create-node/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ config: { node_type: "Airport", node_data: { name: "San Francisco", code: "SFO" } } }) });
    const { output } = (await res.json()) as { output: { status?: string; ref_id?: string } };
    assert.equal(output.status, "Success", JSON.stringify(output));
    assert.equal((await b.reader.getNode(output.ref_id!))?.node_type, "Airport");
  });

  it("seeds Workflow Builder, Job and Dream at boot, with the pages under them; concepts: false seeds nothing", async () => {
    await make({ concepts: false });
    assert.deepEqual(await names(), []);
    const strut = await make();
    assert.deepEqual(await names(), ["App", "App Grants", "App Use", "Artifact Design Style", "Asking About Needs", "Assistant Conversations", "Browser", "Dream", "Errors", "Feature & Workflow Design Sequence", "Finished Work", "Game", "Include Date and Time in Logs", "Installing Packages", "Job", "Journey Tests", "Naming and Labels", "No Programming Timelines or Complexity Bias", "Orchestrator", "Packages", "Peers and Lookups", "Plan", "Problems Found", "Product Development", "Public View", "Recent Apps", "Recent Jobs", "Recent Packages", "Recent Work", "Recent Workflows", "Requirements First", "Reserve Red for Uncaught Exceptions", "Secrets", "Testing a Page Change", "User Story Mappings", "Work for People", "Workflow Builder", "Workflow Language"]);
    // Each Recent Work page keeps the read step it names (`Concept.step`),
    // and context/recent renders the pages under the root from the graph.
    for (const [page, step] of [["Recent Apps", "app/recent"], ["Recent Jobs", "job/recent"], ["Recent Packages", "package/recent"], ["Recent Workflows", "meta/recent-workflows"]] as const) {
      const ref = (await b.reader.namesLike("Concept", page, 1))[0]!.ref_id;
      assert.equal((await b.tx((tx) => b.nodeEngine.readRaw(tx, ref)))!.props["step"], step, page);
    }
    const res = await strut.app.request("/steps/context/recent/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ config: { name: "Recent Work" } }) });
    const { output } = (await res.json()) as { output: { text: string; hash: string } };
    assert.ok(output.text.startsWith("[Recent Work:") && ["Recent Apps:\n", "Recent Jobs:\n", "Recent Workflows:\n"].every((p) => output.text.includes(p)), output.text);
  });

  it("concepts: { personal: true } seeds Personal; an agent walks it with context/concept and graph_get, and the run records both reads", async () => {
    const store = new MemoryRunStore();
    const strut = await make({ concepts: { personal: true }, store });
    assert.deepEqual(await names(), ["App", "App Grants", "App Use", "Artifact Design Style", "Asking About Needs", "Assistant Conversations", "Browser", "Dream", "Errors", "Feature & Workflow Design Sequence", "Finished Work", "Game", "Goals", "Include Date and Time in Logs", "Installing Packages", "Job", "Journey Tests", "Naming and Labels", "No Programming Timelines or Complexity Bias", "Orchestrator", "Packages", "Peers and Lookups", "Personal", "Plan", "Problems Found", "Product Development", "Public View", "Recent Apps", "Recent Events", "Recent Jobs", "Recent Packages", "Recent Work", "Recent Workflows", "Requirements First", "Reserve Red for Uncaught Exceptions", "Secrets", "Testing a Page Change", "User Story Mappings", "Work for People", "Workflow Builder", "Workflow Language"]);
    const root = (await b.reader.namesLike("Concept", "Personal", 1))[0]!.ref_id;
    // A page the person taught, under the root.
    const cooking = (await b.nodes.write({ type: "Concept", data: { name: "Cooking", description: "How meals are planned", docs: "Plan on Sundays." } })).ref_id;
    await b.edges.write({ edge: "PARENT_OF", source_ref_id: root, target_ref_id: cooking });

    const flow = {
      name: "walk",
      input: z.any(),
      steps: [
        { id: "root", type: "context/concept", config: { name: "Personal", tool: "graph_get" } },
        { id: "open", type: "graph/graph-get", config: { node_type: "Concept", name: "Cooking", children: "PARENT_OF" }, depends: "root" },
      ],
    };
    const res = await runWorkflow(flow, {}, await createRegistry([]), { store, services: strut.services });
    assert.equal(res.status, "success", JSON.stringify(res.error));
    const events = await store.getRunEvents("walk", res.runId);
    const end = (id: string) => events.find((e) => e.type === "step.end" && e.path === `walk/${id}`)!;
    const text = (end("root").output as { text: string }).text;
    assert.ok(text.includes('the "Personal" Concept') && text.includes("- Cooking — How meals are planned"), text);
    assert.ok(text.includes('graph_get({ node_type: "Concept", name: "<name>", children: "PARENT_OF" })'), "says how to open the next page");
    assert.equal((end("open").output as { properties: { docs: string } }).properties.docs, "Plan on Sundays.");
    assert.deepEqual(end("root").nodes?.map((n) => n.ref_id), [root], "the page it rendered, never its children");

    // The run's record: one ACCESSED edge to each page, read back as Concept use.
    const runRef = await projectRun(b, store, "walk", res.runId);
    for (const ref of [root, cooking]) assert.deepEqual((await runsThatRead(b, ref)).map((r) => [r.run_ref_id, r.workflow_name]), [[runRef, "walk"]]);
    await strut.close();
  });

  it("puts the Job page at the end of the job agent's system prompt", async () => {
    const systems: string[] = [];
    // Stands in for the core `agent` step: records the system prompt it was handed.
    const fakeAgent = defineStep({
      type: "agent",
      input: z.object({ system: z.string() }).passthrough(),
      output: z.any(),
      async run(cfg) {
        systems.push(cfg.system);
        return { result: "ok", object: { text: "ok", artifacts: [] }, steps: 1, usage: {}, cost: 0 };
      },
    });
    const strut = await make({ registry: await createRegistry([fakeAgent]) });
    const res = await strut.run("job", { prompt: "How does billing work?" });
    assert.equal(res.status, "success", JSON.stringify(res.error));
    const [system] = systems;
    assert.ok(system!.startsWith("You are working on a JOB with a person"), "strut's prompt leads");
    const at = system!.indexOf('Knowledge on this server — the "Job" Concept');
    assert.ok(at > 0 && system!.slice(0, at).endsWith("the next turn's message.\n\n"), "the page follows the mechanics after a blank line");
    assert.ok(system!.slice(at).includes("The work is done when it is VERIFIED"), "the agent's instructions are the page's");
    assert.ok(system!.includes("To record a new kind, add a child Concept here"), "the page whole: the job's read raises the cap for it");
    assert.ok(!system!.includes("open the `Job` Concept: graph/graph-get"), "no tool call to make for the list");
  });

  it("with a root, the assistant's turn and a job's open with it and the Concepts under it, in the prompt and never the system prompt; without one, Recent Work's lists alone", async () => {
    const { default: agent } = await import("./steps/core/agent.js");
    type Carry = { text: string; tags: Record<string, string> } | undefined;
    type Turn = { system: string; prompt: string; tags?: Record<string, string>; carry?: Carry[] };
    const turns: Turn[] = [];
    const fakeAgent = defineStep({
      type: "agent",
      input: z.object({ system: z.string(), prompt: z.string() }).passthrough(),
      output: z.any(),
      async run(cfg) {
        turns.push(cfg as unknown as Turn);
        return { result: "ok", object: { text: "ok", artifacts: [] }, steps: 1, usage: {}, cost: 0 };
      },
    });
    const registry = await createRegistry([fakeAgent]);
    const both = async (strut: Awaited<ReturnType<typeof make>>): Promise<Turn[]> => {
      turns.length = 0;
      for (const [workflow, o] of [["orchestrator", {}], ["job", { job: "job-memory" }]] as const) {
        const res = await strut.run(workflow, { prompt: "send hive a test", ...(workflow === "orchestrator" ? { session: "s-1" } : {}) }, o);
        assert.equal(res.status, "success", JSON.stringify(res.error));
      }
      await strut.close();
      return [...turns];
    };
    for (const [root, concepts] of [["Personal", { personal: true }], ["Organization", { organization: true }]] as const) {
      await ladybug.wipe(b);
      const strut = await make({ concepts, registry });
      const ref = (await b.reader.namesLike("Concept", root, 1))[0]!.ref_id;
      const style = (await b.nodes.write({ type: "Concept", data: { name: "Communication style", description: "Short, plain replies; start a message sent for me with [peel agent].", docs: "Short." } })).ref_id;
      await b.edges.write({ edge: "PARENT_OF", source_ref_id: ref, target_ref_id: style });
      for (const turn of await both(strut)) {
        assert.ok(turn.prompt.startsWith(`[Memory: this server's notes, not the person's words]\nWhat the people here are working toward, and what happened lately`), turn.prompt.slice(0, 200));
        const section = turn.prompt.slice(0, turn.prompt.indexOf("[end of Memory]\n\n"));
        assert.match(section, /write under it, never on it/, "the root's own docs: where to write");
        for (const line of ["- Communication style — Short, plain replies; start a message sent for me with [peel agent].", "- Goals — ", "- Recent Events — "]) assert.ok(section.includes(line), section);
        assert.ok(section.includes(`Under "${root}":`) && !/\bkinds?\b of request|OPEN ITS CONCEPT/.test(section), "in its own words, not a page of instructions'");
        assert.equal(turn.tags!["picked"], "", "no decision model in reach: the root alone");
        assert.ok(turn.prompt.endsWith("send hive a test"), "the message last");
        assert.ok(!turn.system.includes("What the people here are working toward"), "never in the system prompt, which a thread keeps from its first turn");
        assert.match(turn.tags!["memory"]!, /^[0-9a-f]{16}$/, "kept on the turn: what the next one's step reads back");
        // What a compaction of this turn carries over: the whole section, as the real step takes it.
        const carry = (agent.input as z.ZodType<{ carry?: Carry[] }>).parse(turn).carry!;
        assert.deepEqual(carry.filter((c) => c?.text).map((c) => c!.tags), [{ memory: turn.tags!["memory"]!, lists: turn.tags!["lists"]!, picked: "" }]);
        assert.ok(section.includes("\nRecent Work:\n") && turn.prompt.includes(carry[0]!.text), section);
      }
    }

    for (const turn of await both(await make({ registry }))) {
      assert.ok(turn.prompt.startsWith("[Memory: this server's notes, not the person's words]\nRecent Work:\n") && turn.prompt.endsWith("send hive a test"), turn.prompt.slice(0, 200));
      assert.ok(!/What the people here are working toward|Under "/.test(turn.prompt + turn.system), "a host that asks for no root: nothing of one, even with the page in the graph");
      assert.deepEqual([turn.tags!["memory"], turn.tags!["picked"], turn.tags!["recent"]], ["", "", ""]);
      const carry = (agent.input as z.ZodType<{ carry?: Carry[] }>).parse(turn).carry!;
      assert.deepEqual(carry.filter((c) => c?.text).map((c) => c!.tags), [{ lists: turn.tags!["lists"]! }], "the lists alone are carried over");
    }
    await assert.rejects(make({ concepts: { personal: true, organization: true } }), /a server has one root/);
  });

  it("a page under Orchestrator reaches the assistant: listed right after its rules, before the mechanics", async () => {
    const systems: string[] = [];
    const fakeAgent = defineStep({
      type: "agent",
      input: z.object({ system: z.string() }).passthrough(),
      output: z.any(),
      async run(cfg) {
        systems.push(cfg.system);
        return { result: "ok", object: { text: "ok", artifacts: [] }, steps: 1, usage: {}, cost: 0 };
      },
    });
    const strut = await make({ registry: await createRegistry([fakeAgent]) });
    const root = (await b.reader.namesLike("Concept", "Orchestrator", 1))[0]!.ref_id;
    const rule = (await b.nodes.write({ type: "Concept", data: { name: "Short replies", description: "Always: a sentence or two, unless the person asks for more.", docs: "Short." } })).ref_id;
    await b.edges.write({ edge: "PARENT_OF", source_ref_id: root, target_ref_id: rule });
    const res = await strut.run("orchestrator", { prompt: "hi", session: "s-1" });
    assert.equal(res.status, "success", JSON.stringify(res.error));
    const system = systems.at(-1)!;
    assert.ok(system.startsWith("# Role & Persona\nYou are the user's assistant"), "the rules first, as they are");
    const at = system.indexOf('Knowledge on this server — the "Orchestrator" Concept');
    assert.ok(at > 0 && system.slice(0, at).includes("listed immediately after these rules"), "after the rules that say so");
    assert.ok(system.slice(at).includes("- Short replies — Always: a sentence or two, unless the person asks for more."), system.slice(at));
    assert.ok(at < system.indexOf('the "Job" Concept'), "before the kinds of job");
    await strut.close();
  });

  it("puts the Workflow Builder page in a chat's system prompt unless the host passes its own", async () => {
    const bodies: Array<{ system: unknown }> = [];
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        bodies.push(JSON.parse(raw));
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "recorded" } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    process.env["ANTHROPIC_API_KEY"] = "test-key";
    process.env["ANTHROPIC_BASE_URL"] = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const systemOf = (body: { system: unknown }): string =>
      typeof body.system === "string" ? body.system : (body.system as Array<{ text: string }>).map((s) => s.text).join("");
    const turn = async (strut: Awaited<ReturnType<typeof make>>) => {
      const res = await strut.app.request("/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: "hi" }) });
      const { chatId } = (await res.json()) as { chatId: string };
      for (let i = 0; i < 200 && (await chats.getMeta(chatId))?.status === "live"; i++) await new Promise((r) => setTimeout(r, 25));
    };
    try {
      await turn(await make());
      assert.ok(systemOf(bodies[0]!).includes('Knowledge on this server — the "Workflow Builder" Concept'));
      await turn(await make({ chatSystem: () => "HOST-SECTION" }));
      assert.ok(systemOf(bodies[1]!).includes("HOST-SECTION"));
      assert.ok(!systemOf(bodies[1]!).includes("Knowledge on this server"), "the host's hook replaces the default");
    } finally {
      server.close();
    }
  });
});

import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import { z } from "zod";
import { defineStep, type RunEvent, type StepContext } from "./core.js";
import { runWorkflow } from "./runner.js";
import type { GraphBackend } from "./graph/backend.js";
import { seedStrutDomain } from "./graph/schema-seed.js";
import { seedConceptSchema, testBackends } from "./graph/test-util.js";
import dictationAdd from "./steps/lib/dictation/add.js";
import { contentHash } from "./version.js";
import { createRegistry } from "./steps/registry.js";
import { validateWorkflowYaml } from "./validate.js";
import { WorkspaceManager, flowFromYaml } from "./workspace.js";
import { createStrut } from "./createStrut.js";
import { MemoryRunStore } from "./store.js";
import { personToken } from "./auth.js";
import { hostConfigFromEnv } from "./server.js";
import { JOB_WORKFLOW } from "./job-seed.js";
import { ORCHESTRATOR_PAGE, ORCHESTRATOR_WORKFLOW, orchestratorRules, orchestratorWorkflowYaml, personalOrchestratorSystem, seedOrchestratorWorkflow } from "./orchestrator-seed.js";
import { resolveArtifactRefs } from "./artifact-refs.js";
import { resolveTemplate } from "./expr.js";
import { readFile } from "node:fs/promises";
import { STRUT_CONCEPTS, parseConceptFile } from "./concept-seed.js";

type Params = { tools: string[]; system: string; rules: string; rulesText?: string };
const paramsOf = (text: string) => (yaml.load(text) as { params: Params }).params;
/** The `Orchestrator` page's text as strut ships it: what the `rules` step
 *  reads, from the graph or, where none holds the page, from this file. */
const RULES = await orchestratorRules();
/** Strut's own words in the system prompt: the rules (the `Orchestrator`
 *  page's text), then the mechanics. */
const promptOf = (text: string) => `${RULES}\n\n${paramsOf(text).system}`;
/** A page under `Orchestrator` as strut ships it: a rule the turn opens when
 *  its description says, listed (name + description) after the rules. */
const ruleUnder = async (name: string) => parseConceptFile(`${name}.md`, await readFile(join(STRUT_CONCEPTS.dir, `${name}.md`), "utf-8"), STRUT_CONCEPTS.prefix);

const quiet = () => ({ serveUi: false, enableChat: false, scheduler: false as const, stt: false as const, store: new MemoryRunStore() });

describe("the orchestrator workflow strut ships", () => {
  it("the template is a valid workflow over strut's own registry: job/dir → context/concept three times (the rules, a page; the kinds of job, the kinds of build, no docs) → strut/list-peers → (a prepared turn's scripted reply) → agent (session, no built-ins) → pack, every grant a strut step", async () => {
    const text = await orchestratorWorkflowYaml();
    const registry = await createRegistry([]);
    const v = validateWorkflowYaml(text, { registry });
    assert.equal(v.ok, true, JSON.stringify(v.errors, null, 2));

    const flow = flowFromYaml(ORCHESTRATOR_WORKFLOW, "v1", text);
    assert.deepEqual(flow.steps.map((s) => s.type), ["job/dir", "context/concept", "context/concept", "context/concept", "strut/list-peers", "proposal/standing", "context/recent", "context/memory", "if", "pack", "if", "lingo/correct", "git/pr-merge-plan", "agent", "if", "job/start", "pack"]);
    // The rules are a Concept page (plans/claim-trials.md §1): read as it
    // is, so the turn opens it and its claims judge the turn. The workflow
    // carries no copy of it: where no graph holds the page, the step reads
    // the file strut ships (graph/graph-get, `conceptFiles`).
    assert.deepEqual(flow.steps.find((st) => st.id === "rules")!.config, { name: "{{ params.rules }}", frame: false, max: 20000 });
    assert.equal(paramsOf(text).rules, ORCHESTRATOR_PAGE);
    assert.equal(paramsOf(text).rulesText, undefined, "no copy of the page in the workflow");
    assert.match(RULES, /^# Role & Persona\nYou are the user's assistant in one continuous conversation\./);
    assert.ok(RULES.length < 20000, "the page fits the step's max");
    const memoryOf = (t: string) => (yaml.load(t) as { params: { memoryConcept?: string } }).params.memoryConcept;
    assert.equal(memoryOf(text), "", "no memory unless the host keeps a root");
    assert.equal(memoryOf(await orchestratorWorkflowYaml({ memoryConcept: "Personal" })), "Personal");
    assert.equal(flow.inputBlock?.["prompt"]?.required ?? true, true);
    for (const k of ["session", "context"]) assert.equal(flow.inputBlock?.[k]?.required, false, `${k} is optional`);
    // Two lists, children alone: the kinds of work a job does here (Job)
    // and the kinds of thing built here (Workflow Builder, itself a kind
    // under Job). The pages' docs are those agents' instructions;
    // each list ends with how to open a kind's page (graph/graph-get, a
    // grant), for when this agent needs one to talk the person through it.
    assert.deepEqual(flow.steps.find((st) => st.id === "concepts")!.config, { name: "{{ params.concept }}", docs: false, tool: "graph_graph_get" });
    assert.deepEqual(flow.steps.find((st) => st.id === "builds")!.config, { name: "{{ params.buildConcept }}", docs: false, tool: "graph_graph_get" });
    assert.ok(paramsOf(text).tools.includes("graph/graph-get"), "the tool the lists name is granted");
    assert.match(promptOf(text), /Open a kind's Concept yourself \(`graph\/graph-get`\) only when you need to check what the user must decide before work starts\./);
    // The question is shown separately from `text`: the reply never asks it too.
    assert.match(promptOf(text), /put\s+the question in `ask`\. It\s+is shown separately from `text`, so `text` leads up to it and never\s+asks it too: what you need from the person — a decision, names, a\s+yes — is said once, in `ask`\./);
    // Generic orchestrator prompts never assume a host renders items "under your reply" (Peel, tribes, voice do not).
    assert.doesNotMatch(promptOf(text), /under your reply|shown under `text`/);
    assert.match(promptOf(text), /Never refer to deliverables, cards, or links as "below"/);
    const people = (await ruleUnder("Work for People")).docs!;
    assert.match(people, /open its Concept in the second list \(`Worker Tasks`, where\s+this server has one\)/, "work by people: the page the person's decisions are on, before the build");
    // Where a package keeps that work, "the work" asked about is that work, read by the steps its page names, in the turn (plans/admin-asks-assistant.md).
    assert.match(people, /is about THAT work, never your jobs, unless it names one: open\s+that package's Concept in the second list before you answer, and read\s+with the steps it names, in the turn\./);
    assert.match(promptOf(text), /under the `Work for People` Concept/, "the rules point to it");
    assert.match(promptOf(text), /Find or inspect the step if needed \(`meta\/search-steps`, `meta\/get-step`\)[^]*Run the named step \(`meta\/run-step`\)/);
    // A host that grants it too (stakgraph's lab, Peel) does not list it twice.
    const hosted = paramsOf(await orchestratorWorkflowYaml({ tools: ["graph/graph-get", "graph/graph-search"] })).tools;
    assert.equal(hosted.filter((t) => t === "graph/graph-get").length, 1);
    assert.ok(hosted.includes("graph/graph-search"));
    const params = (yaml.load(text) as { params: { concept: string; buildConcept: string } }).params;
    assert.deepEqual([params.concept, params.buildConcept], ["Job", "Workflow Builder"]);
    const turn = flow.steps.find((st) => st.id === "turn")!.config as Record<string, unknown>;
    // A launch that names an agent hands it the turn (plans/agent-containers.md §9.1).
    assert.equal(flow.inputBlock?.["agent"]?.required, false);
    assert.equal(turn["agent"], "{{ input.agent }}");
    // The job the reply starts runs on the same agent.
    assert.equal((flow.steps.find((st) => st.id === "started")!.config as Record<string, unknown>)["agent"], "{{ input.agent }}");
    const ask = (turn["schema"] as { properties: { ask: { description: string } } }).properties.ask.description;
    assert.match(ask, /shown separately from `text`, so `text` never asks it too/);
    const artifactsDesc = (turn["schema"] as { properties: { artifacts: { description: string } } }).properties.artifacts.description;
    assert.doesNotMatch(artifactsDesc, /under your reply/);
    assert.match(artifactsDesc, /never refer to them as 'below'/);
    // The person's standing (proposal/standing) heads the turn's message only
    // when strut's records say they are an admin: a member, a person token
    // (Peel, the daemon: a person, never a role) and a host's launch with the
    // key (Hive, voice) add nothing, so every other host reads as before.
    // `scripted` and `lingo` are in every run's scope: undefined when skipped.
    const message = (
      standing: { admin?: boolean },
      scripted?: { prompt: string },
      recent = { text: "", hash: "" },
      memory = { text: "", hash: "" },
      lingo?: { lines: Array<{ text?: string }> },
      prPlan = { contextText: "" },
    ) =>
      resolveTemplate(turn["prompt"] as string, { input: { prompt: "make it public", context: { line: "Tue 17 Nov 11:34. " } }, peers: { peers: [] }, standing, scripted, recent, memory, lingo, prPlan });
    assert.equal(message({ admin: true }), "Tue 17 Nov 11:34. The person is an admin of this server: what needs an admin to approve, they approve themself. make it public");
    assert.equal(message({ admin: false }), "Tue 17 Nov 11:34. make it public");
    assert.equal(message({}), "Tue 17 Nov 11:34. make it public");
    assert.equal(
      message({}, undefined, { text: "", hash: "" }, { text: "", hash: "" }, undefined, { contextText: "PR PLAN\n\n" }),
      "PR PLAN\n\nTue 17 Nov 11:34. make it public",
    );
    // A prepared turn's message is the package's, fenced (plans/package-seams.md §7).
    assert.equal(message({}, { prompt: "started for the person by x: <<<message\nhi\n>>>" }), "Tue 17 Nov 11:34. started for the person by x: <<<message\nhi\n>>>");
    // Lingo rewrites human turns in place when matched; verbatim stays in `message`.
    assert.equal(message({}, undefined, { text: "", hash: "" }, { text: "", hash: "" }, { lines: [{ text: "make Stadeum public" }] }), "Tue 17 Nov 11:34. make Stadeum public");
    assert.equal(turn["message"], "{{ input.prompt }}");
    // `human` runs in parallel and skips `$prepared` and `$wake` turns.
    const humanCfg = flow.steps.find((st) => st.id === "human")!.config as { cond: string };
    const isHuman = ($prepared?: unknown, $wake?: unknown) => resolveTemplate(humanCfg.cond, { $prepared, $wake });
    assert.deepEqual([isHuman(), isHuman({ brief: "b" }), isHuman(undefined, { runId: "r-1" })], [true, false, false]);
    // What the person most likely means (plans/recent-work.md) heads the
    // message when it changed, and the turn keeps its hash on its line.
    assert.equal(message({}, undefined, { text: "RECENT\n\n", hash: "h" }), "RECENT\n\nTue 17 Nov 11:34. make it public");
    assert.deepEqual(flow.steps.find((st) => st.id === "recent")!.config, { name: "{{ params.recentConcept }}", session: "{{ input.session }}" });
    // This server's memory (plans/organization-memory.md) before it, the same way.
    assert.equal(message({}, undefined, { text: "RECENT\n\n", hash: "h" }, { text: "MEMORY\n\n", hash: "m" }), "MEMORY\n\nRECENT\n\nTue 17 Nov 11:34. make it public");
    const memoryCfg = flow.steps.find((st) => st.id === "memory")!.config as Record<string, unknown>;
    assert.deepEqual(memoryCfg, { name: "{{ params.memoryConcept }}", lists: "{{ params.recentConcept ? '' : params.listsConcept }}", session: "{{ input.session }}", message: "{{ input.prompt }}", have: ["{{ params.rules }}", "{{ params.concept }}", "{{ params.buildConcept }}", "{{ params.recentConcept }}"], picked: "{{ params.memoryPicked && !$prepared }}" });
    assert.equal((yaml.load(text) as { params: { memoryPicked?: unknown } }).params.memoryPicked, true);
    // Off for a run that says so, and on a prepared turn, which calls no model.
    const picks = (memoryPicked: boolean, $prepared?: unknown) => resolveTemplate(memoryCfg["picked"] as string, { params: { memoryPicked }, $prepared });
    assert.deepEqual([picks(true), picks(false), picks(true, { brief: "b" })], [true, false, false]);
    // Neither needs anything before it, so they run beside the rest; the turn waits for all of them.
    for (const id of ["recent", "memory", "human", "prPlan"]) assert.deepEqual(flow.steps.find((st) => st.id === id)!.depends, []);
    assert.deepEqual(flow.steps.find((st) => st.id === "turn")!.depends, ["standing", "recent", "memory", "scripted", "lingo", "prPlan"]);
    assert.deepEqual(turn["tags"], { memory: "{{ memory.hash }}", lists: "{{ memory.lists || '' }}", picked: "{{ memory.ids }}", recent: "{{ recent.hash }}" });
    assert.deepEqual(turn["carry"], ["{{ memory.carry }}", "{{ recent.carry }}"], "a compaction drops neither");
    // Recent Work's lists come from the memory, or from their own step when that one is given its name.
    const { recentConcept, listsConcept } = (yaml.load(text) as { params: { recentConcept: string; listsConcept: string } }).params;
    assert.deepEqual([recentConcept, listsConcept], ["", "Recent Work"]);
    const lists = (params: object) => resolveTemplate(memoryCfg["lists"] as string, { params: { recentConcept, listsConcept, ...params } });
    assert.deepEqual([lists({}), lists({ recentConcept: "Recent Work" })], ["Recent Work", ""]);
    assert.match((await ruleUnder("Public View")).docs!, /approves it there — the person themself, when the line before their\s+message says they are an admin\./);
    assert.equal(turn["systemAtCompaction"], undefined, "a session keeps its first turn's prompt");
    assert.deepEqual(turn["toolFilter"], ["none"]);
    assert.equal(
      turn["system"],
      "{{ rules.text }}\n\n{{ params.system }}\n{{ concepts.text }}\n{{ builds.text }}\n",
      "the rules (the page), the mechanics, then the two lists; the memory is in the turn's prompt",
    );
    // The last newline is what a line for a person's own pages left here on a
    // host that kept none: without it, every conversation begun before holds
    // another prompt, and the claims on these Concepts stop judging it.
    const before = "{{ rules.text }}\n\n{{ params.system }}\n{{ concepts.text }}\n{{ builds.text }}\n{{ personal.text }}";
    const scope = { rules: { text: "R" }, params: { system: "M" }, concepts: { text: "C" }, builds: { text: "B" }, personal: { text: "" } };
    assert.equal(resolveTemplate(turn["system"] as string, scope), resolveTemplate(before, scope));

    const { tools } = paramsOf(text);
    for (const t of ["job/start", "job/continue", "job/cancel", "job/list", "job/get", "job/read"]) assert.ok(tools.includes(t), t);
    // The meta steps it holds: a run, here or on a peer, read inside the turn;
    // and a step found, read and run BY NAME (what a Concept page names: a
    // package's own reads; in a turn meta/run-step runs only a step that
    // reads, and proposes one only an admin approves).
    assert.deepEqual(tools.filter((t) => t.startsWith("meta/")).sort(), ["meta/get-run", "meta/get-step", "meta/run-step", "meta/search-steps"]);
    assert.ok(!tools.includes("meta/*"), "never the authoring surface");
    // Memory is a host's, per person (Peel grants it): one store for a whole
    // workspace is nobody's.
    assert.deepEqual(tools.filter((t) => t.startsWith("memory/")), []);
    assert.ok(!/memory\//.test(promptOf(text)), "the prompt names no memory step");
    for (const t of tools) {
      assert.ok(!t.includes("*"), `strut's own list names steps, never globs: ${t}`);
      assert.ok(registry[t], `a grant strut cannot honor: ${t}`);
    }

    // A workflow build is a job of KIND `Workflow Builder`
    // (plans/one-job-agent.md §5): ONE sentence here — what is built is the
    // `Workflow Builder` tree's kinds (the second list this prompt ends
    // with), and the rule rides on job/start's own schema, beside the call.
    // Never a noun the person hears: the prompt names no "builder job", and
    // tells the agent to talk in the person's words.
    const system = promptOf(text).replace(/\s+/g, " ");
    assert.ok(
      system.includes("Workflows & Published Apps** (building, changing, testing, or debugging a workflow or an app published here or on a peer, or matching an entry under the `Workflow Builder` list): - Set `kind` to `Workflow Builder`."),
      system,
    );
    assert.ok(system.includes("If it matches a specific entry under `Workflow Builder`, name that entry in the job's brief."), system);
    assert.doesNotMatch(system, /workflow: builder/, "the orchestrator no longer picks a workflow");
    // Anything of a package installed or opened here is changed here (§7;
    // the Packages page), even when the person names its repository.
    assert.ok(system.includes("Installed or Opened Package** (listed in `Recent Packages` or `package/recent` with `package …` or `repo …, opened here`): - Changed in place on this server, even when the user names its git repository or asks to fork it."), system);
    assert.ok(system.includes("Set `kind` to `Workflow Builder`. - Include `\"follow the Packages Concept\"` in the brief. - **Never** pass that package's repository in `repos`."), system);
    // Code in a repository is a code job's, whatever the person calls it
    // and whichever peer holds it: "an interface for peel" (a phone app)
    // once went to a builder on the peer that lists Peel's repositories.
    assert.ok(system.includes("Repository Code Changes** (any code in a git repository, even when the user calls it a phone, desktop, or web app, service, or library)"), system);
    // Changing a page of knowledge is the turn's own, a proposal like its others: never a job's.
    assert.ok(
      system.includes("A Concept is this server's knowledge: what you and the jobs here are told.") &&
        system.includes("Each Concept change creates a card for the user to accept. State in one line what the card will change."),
      system,
    );
    // How the tree is built, the dream's own rule (Dream.md, "Where a
    // lesson goes"): a root stays short and the tree grows under it, and
    // what applies on every turn is a page directly under the root, whose
    // description the job's list always shows.
    assert.ok(
      system.includes("Root Concepts (`Job`, `Workflow Builder`, `Orchestrator`) stay as they are. Never add text to them or edit them directly.") &&
        system.includes("Rule for every job: add a new Concept (`knowledge/add-page`) directly under `Job` whose description states when it applies."),
      system,
    );
    // "Remember that…" is a change to the tree, not this conversation's
    // memory: told to remember a rule for every job, the assistant called
    // no tool and said it would pass it on (a real model, 2026-11-25).
    assert.ok(
      system.includes('What this conversation remembers reaches no other conversation and no job, while a Concept reaches all of them. Whenever the user asks to change a Concept or tells you to remember a rule for future work ("from now on", "always", "every job should"), propose a Concept change in the turn:'),
      system,
    );
    // A page from git: asked to change `Plan`, the assistant offered a pull
    // request to strut's repository (a real model, 2026-11-25), and on peel
    // (2026-12-14) it would not change its own package's page in the
    // repository it follows. The change goes where the page comes from, for
    // a person who can change that repository; for anyone else, on a page
    // under it.
    assert.ok(
      system.includes("A Concept whose text comes from git (shipped by this server or a package) is reset on every startup, so `knowledge/edit-page` skips changes to it and names its source repository.") &&
        system.includes("When the user can change that repository (`git/repositories` lists it), make the change as a code change in that repository via a job."),
      system,
    );
    // Every reply matches the person's tone: technical only with a technical person, and brief.
    assert.ok(
      system.includes("Match the user's technical level. Use technical terms only if the user does. Keep replies brief, natural, and conversational, like a chat message rather than a report."),
      system,
    );
    // Its own rules come from git too, so a rule for the assistant on this
    // server is a page under `Orchestrator`, which context/concept lists
    // right after them (`frame: false`).
    assert.ok(
      system.includes("These rules are the `Orchestrator` Concept. Any rule for how you work across every conversation here is a Concept directly under `Orchestrator`, listed immediately after these rules. On every turn, when one applies according to its description, open that Concept (`graph/graph-get`) and follow it."),
      system,
    );
    for (const t of ["knowledge/edit-page", "knowledge/add-page"]) {
      assert.ok(tools.includes(t), `the assistant holds ${t}`);
      assert.ok((yaml.load(text) as { params: { approve: string[] } }).params.approve.includes(t), `and asks before ${t}`);
    }
    assert.ok((await ruleUnder("Peers and Lookups")).docs!.replace(/\s+/g, " ").includes("a change to a peer's code is still a job here, with its repositories"));
    assert.doesNotMatch(system, /builder job/i, "no internal noun for the person to repeat");
    assert.ok(system.includes("(kinds under `Job`, and kinds under `Workflow Builder`)"), "the second list says what it is");
    assert.ok(system.includes("Talk in the user's words"), "a posture for every reply, not a renaming table");
    const start = z.toJSONSchema(registry["job/start"]!.input) as { properties: Record<string, { enum?: string[]; description?: string }> };
    // job/start still reads `workflow` from a caller that sends it, a closed
    // set, and tells a model to leave it out: `kind` says what the work is,
    // and `peer` where a build is published.
    assert.deepEqual(start.properties["workflow"]!.enum, ["job", "builder"], "a closed set: the model never names an arbitrary workflow");
    assert.match(start.properties["workflow"]!.description!, /^Leave it out: one job does every kind of work, and `kind` says which\./);
    assert.match(start.properties["kind"]!.description!, /"Workflow Builder" for a workflow or an app to build, change, test or debug/);
    assert.match(start.properties["peer"]!.description!, /^Only for a BUILD — a workflow or an app to build, change, test or debug — published on another server/);
    assert.match(start.properties["peer"]!.description!, /Never for code: a repository is checked out here, whichever peer holds it\./);
  });

  it("model, reasoning and stream are launch KNOBS: grantWidenedBy passes them, and still refuses a tool the template does not grant", async () => {
    const { grantWidenedBy } = await import("./closure.js");
    const text = await orchestratorWorkflowYaml();
    const registry = await createRegistry([]);
    const flow = flowFromYaml(ORCHESTRATOR_WORKFLOW, "v1", text);
    assert.equal(grantWidenedBy(flow, { model: "claude-haiku-4-5", reasoning: "none", stream: true }, registry), null);
    assert.equal(grantWidenedBy(flow, { tools: ["job/start"] }, registry), null, "narrowing is fine");
    assert.match(grantWidenedBy(flow, { tools: ["job/start", "exec"] }, registry) ?? "", /"exec" \(params\.tools\)/);
    const p = (yaml.load(text) as { params: Record<string, unknown> }).params;
    assert.deepEqual([p["model"], p["reasoning"], p["stream"]], ["claude-sonnet-5-5", "medium", false], "defaults keep today's behaviour");
    const turn = flow.steps.find((st) => st.id === "turn")!.config as Record<string, unknown>;
    assert.equal(turn["reasoning"], "{{ params.reasoning }}");
    assert.equal(turn["stream"], "{{ params.stream }}");
    const reply = turn["schema"] as { properties: Record<string, unknown> };
    assert.deepEqual(Object.keys(reply.properties).slice(0, 2), ["text", "start"], "text first, so it streams before the rest");
    assert.deepEqual((reply.properties["start"] as any).required, ["brief", "title"]);
    // `start` takes what the job/start tool takes, but a DAG step after the
    // agent sees only THIS turn's files: the agent hands its tools alone the
    // files of the thread's earlier turns.
    assert.deepEqual(Object.keys((reply.properties["start"] as any).properties), ["brief", "title", "kind", "peer", "repos", "attachments", "budgetUsd"], "no `workflow`: one job does every kind of work");
    const started = flow.steps.find((st) => st.id === "started")!.config as Record<string, unknown>;
    assert.equal(started["workflow"], undefined);
    for (const k of ["kind", "peer", "repos", "attachments", "budgetUsd"]) assert.equal(started[k], `{{ turn.object.start.${k} }}`);
    assert.ok(
      String(p["system"]).replace(/\s+/g, " ").includes("or to hand the job a file from an earlier message: `start` carries only this message's files."),
    );
  });
  it("the reply's artifacts take an app by name, which strut resolves as it does the builder's; a wake says what the job made shows under the reply", async () => {
    const text = await orchestratorWorkflowYaml();
    const turn = flowFromYaml(ORCHESTRATOR_WORKFLOW, "v1", text).steps.find((st) => st.id === "turn")!.config as any;
    const item = turn.schema.properties.artifacts.items;
    assert.equal(item.additionalProperties, false);
    const entry = { id: "ask-x", kind: "app", title: "Ask X", app: "x-research", version: "v2" };
    for (const k of Object.keys(entry)) assert.ok(item.properties[k], `the reply's schema takes \`${k}\``);
    const appVersion = async (name: string, version?: string) => (name === "x-research" ? { version: version ?? "v2", hash: "h" } : null);
    assert.deepEqual(await resolveArtifactRefs({ artifacts: [entry] }, { runId: "r", exists: async () => false, appVersion }), [
      { id: "ask-x", kind: "app", title: "Ask X", url: "/apps/x-research/v2/files/dist/index.html", app: { name: "x-research", version: "v2", hash: "h" } },
    ]);
    const p = (yaml.load(text) as { params: Record<string, string> }).params;
    assert.ok(p["system"]!.replace(/\s+/g, " ").includes('an app by its name, `{ kind: "app", app: "<name>" }`'));
    assert.ok(p["wake"]!.includes('do not describe or list in `artifacts` what it produced — it reaches the person on its own (never refer to it as "below" or "under this message")'));
    assert.ok(!p["wake"]!.includes("under your reply"));
  });
  it("the host's delta is appended after strut's tools and prompt, and changes the hash; an empty one does not", async () => {
    const plain = await orchestratorWorkflowYaml();
    const delta = await orchestratorWorkflowYaml({ tools: ["sphinx/*", "calendar/*"], system: "\nThe person's chats are on their Mac.\n" });
    const p = paramsOf(plain);
    const d = paramsOf(delta);
    assert.deepEqual(d.tools, [...p.tools, "sphinx/*", "calendar/*"]);
    assert.equal(d.system, `${p.system.trimEnd()}\n\nThe person's chats are on their Mac.\n`);
    assert.notEqual(contentHash(plain), contentHash(delta));
    assert.equal(contentHash(await orchestratorWorkflowYaml({ tools: [], system: " " })), contentHash(plain));
  });

  it("is sealed: a job's meta/run-workflow never reaches a host's private tools through it", async () => {
    assert.equal((yaml.load(await orchestratorWorkflowYaml()) as { sealed?: boolean }).sealed, true);
  });

  it("a person's own strut's section (plans/chained-orchestrators.md §1): where a request belongs, the org's orchestrator on the person's thread with a room, the reply relayed", async () => {
    const section = personalOrchestratorSystem("tom-1");
    const strutsOwn = paramsOf(await orchestratorWorkflowYaml()).system.trimEnd();
    const text = await orchestratorWorkflowYaml({ system: section });
    assert.equal(paramsOf(text).system, `${strutsOwn}\n\n${section.trim()}\n`, "appended after strut's own, as any host's");
    // One thread per LOCAL conversation on the org, never one for every conversation (hive#5602 review).
    assert.ok(section.includes('strut/run-workflow { peer: <org>, workflow: "orchestrator", input: { prompt, session: "tom-1/<conversation>" }, room: true }'));
    assert.ok(!section.includes("tom-1/<org>"));
    assert.match(section, /`text` is your `text`, word for word; its `ask` is your `ask`; its `artifacts` are your `artifacts`/);
    // It renders a valid workflow, no `{{ }}` for the params resolver to touch.
    assert.ok(!section.includes("{{"));
    assert.equal(paramsOf(text).system, flowFromYaml(ORCHESTRATOR_WORKFLOW, "v1", text).params!["system"]);
    // The person's id heads a session id, so it must be one's segment.
    assert.throws(() => personalOrchestratorSystem("tom 1"), /first segment of a session id/);
    assert.throws(() => personalOrchestratorSystem(""), /first segment of a session id/);
  });

  it("is open to another strut only through a person's credential (`peer: person`); a host's delta may close it", async () => {
    assert.equal((yaml.load(await orchestratorWorkflowYaml()) as { peer?: unknown }).peer, "person");
    assert.ok(!("peer" in (yaml.load(await orchestratorWorkflowYaml({ peer: false })) as object)));
  });

  it("the host's delta may name the model, or none (null), so the turn runs on the connected model", async () => {
    assert.equal(paramsOf(await orchestratorWorkflowYaml({ model: "openai/gpt-5" })).model, "openai/gpt-5");
    assert.ok(!("model" in paramsOf(await orchestratorWorkflowYaml({ model: null }))));
    assert.equal(paramsOf(await orchestratorWorkflowYaml()).model, paramsOf(await orchestratorWorkflowYaml({ tools: [] })).model);
  });

  it("createStrut seeds it by content hash beside job: once, as a seed; a reboot is a no-op; a changed delta publishes, and taking it back out makes the first version active again; `orchestrator: false` seeds nothing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orch-seed-"));
    const fresh = await mkdtemp(join(tmpdir(), "orch-seed-off-"));
    try {
      const ws = () => new WorkspaceManager(dir);
      const versions = async () => {
        const meta = await ws().getWorkflowMetadata(ORCHESTRATOR_WORKFLOW);
        return Object.entries(meta!.versions).map(([v, m]) => [v, m.source]).sort();
      };

      const a = await createStrut({ workspace: ws(), ...quiet() });
      const listed = (await (await a.app.request("/workflows")).json()) as Array<{ name: string; category?: string }>;
      assert.equal(listed.find((w) => w.name === ORCHESTRATOR_WORKFLOW)?.category, "orchestrator");
      assert.ok(listed.some((w) => w.name === JOB_WORKFLOW), "job is still seeded");
      assert.deepEqual(await versions(), [["v1", "seed"]]);
      assert.equal(await ws().getWorkflowSource(ORCHESTRATOR_WORKFLOW, "v1"), await orchestratorWorkflowYaml(), "published as the template's text");

      await createStrut({ workspace: ws(), ...quiet() });
      assert.deepEqual(await versions(), [["v1", "seed"]], "the same template publishes nothing");

      await createStrut({ workspace: ws(), ...quiet(), orchestrator: { tools: ["sphinx/*"] } });
      assert.deepEqual(await versions(), [["v1", "seed"], ["v2", "seed"]]);
      assert.equal((await ws().getWorkflowMetadata(ORCHESTRATOR_WORKFLOW))!.active, "v2");
      assert.equal(paramsOf(await ws().getWorkflowSource(ORCHESTRATOR_WORKFLOW, "v2")).tools.at(-1), "sphinx/*");

      // Taken back out: v1 is active again, nothing new published.
      await createStrut({ workspace: ws(), ...quiet() });
      assert.deepEqual(await versions(), [["v1", "seed"], ["v2", "seed"]]);
      assert.equal((await ws().getWorkflowMetadata(ORCHESTRATOR_WORKFLOW))!.active, "v1");

      const off = await createStrut({ workspace: new WorkspaceManager(fresh), ...quiet(), orchestrator: false });
      const names = ((await (await off.app.request("/workflows")).json()) as Array<{ name: string }>).map((w) => w.name);
      assert.ok(!names.includes(ORCHESTRATOR_WORKFLOW));
      assert.ok(names.includes(JOB_WORKFLOW), "job is seeded on its own switch");
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(fresh, { recursive: true, force: true });
    }
  });

  it("the bundled server takes the host's delta from the file STRUT_HOST_CONFIG names", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orch-host-config-"));
    try {
      assert.deepEqual(hostConfigFromEnv({}), {}, "unset: no delta");

      const file = join(dir, "host.json");
      await writeFile(file, JSON.stringify({ orchestrator: { tools: ["sphinx/*"], system: "Peel's section." }, job: { tools: ["pod/*"] } }));
      const opts = hostConfigFromEnv({ STRUT_HOST_CONFIG: file });
      assert.deepEqual(opts, { orchestrator: { tools: ["sphinx/*"], system: "Peel's section." }, job: { tools: ["pod/*"] } });

      const ws = new WorkspaceManager(join(dir, "ws"));
      await createStrut({ workspace: ws, ...quiet(), ...opts });
      const seeded = paramsOf(await ws.getWorkflowSource(ORCHESTRATOR_WORKFLOW, "v1"));
      assert.equal(seeded.tools.at(-1), "sphinx/*");
      assert.ok(seeded.system.trimEnd().endsWith("Peel's section."));
      assert.equal(paramsOf(await ws.getWorkflowSource(JOB_WORKFLOW, "v1")).tools.at(-1), "pod/*");

      await writeFile(file, "{ not json");
      assert.throws(() => hostConfigFromEnv({ STRUT_HOST_CONFIG: file }), /STRUT_HOST_CONFIG: could not read/);
      await writeFile(file, JSON.stringify({ orchestrator: { tools: "sphinx/*" } }));
      assert.throws(() => hostConfigFromEnv({ STRUT_HOST_CONFIG: file }), /"orchestrator" must be/);
      // The wake's switch and cap (src/wake.ts) ride on the same delta.
      await writeFile(file, JSON.stringify({ orchestrator: { wake: false, wakeMax: 2 } }));
      assert.deepEqual(hostConfigFromEnv({ STRUT_HOST_CONFIG: file }), { orchestrator: { wake: false, wakeMax: 2 } });
      await writeFile(file, JSON.stringify({ orchestrator: { wake: "no" } }));
      assert.throws(() => hostConfigFromEnv({ STRUT_HOST_CONFIG: file }), /"orchestrator.wake" must be/);
      await writeFile(file, JSON.stringify({ orchestrator: { wakeMax: -1 } }));
      assert.throws(() => hostConfigFromEnv({ STRUT_HOST_CONFIG: file }), /"orchestrator.wakeMax" must be/);
      assert.throws(() => hostConfigFromEnv({ STRUT_HOST_CONFIG: join(dir, "missing.json") }), /could not read/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// The seeded orchestrator through a whole strut, against a stand-in
// Anthropic endpoint and a stand-in host collecting run.end callbacks.
describe("the orchestrator, end to end", () => {
  let dir = "";
  const servers: http.Server[] = [];
  let saved: Record<string, string | undefined> = {};
  const ENV = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "STRUT_API_KEY", "AI_SDK_LOG_WARNINGS"];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "orch-e2e-"));
    saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    process.env["ANTHROPIC_API_KEY"] = "test-key";
    process.env["AI_SDK_LOG_WARNINGS"] = "false";
    delete process.env["STRUT_API_KEY"];
  });
  afterEach(async () => {
    for (const s of servers.splice(0)) s.close();
    await rm(dir, { recursive: true, force: true });
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k]!;
    }
  });

  const listen = async (handler: (body: any, raw: string) => string | undefined): Promise<string> => {
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const out = handler(JSON.parse(raw), raw);
        if (out === undefined) res.writeHead(204).end();
        else {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(out);
        }
      });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(server.address() as any).port}`;
  };
  const sse = (o: any) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
  const start = () =>
    sse({
      type: "message_start",
      message: {
        id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-5",
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 },
      },
    });
  const toolUse = (id: string, name: string, input: unknown) =>
    start() +
    sse({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name, input: {} } }) +
    sse({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }) +
    sse({ type: "content_block_stop", index: 0 }) +
    sse({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 20 } }) +
    sse({ type: "message_stop" });
  const until = async <T>(find: () => T | undefined): Promise<T> => {
    for (let i = 0; i < 1500; i++) {
      const v = find();
      if (v !== undefined) return v;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("never happened");
  };

  /** A strut with the seeded orchestrator (the host's section added) and a
   *  stand-in `job` (strut's has the coding built-ins). `orch` is every
   *  orchestrator request, `job` every job request. */
  const boot = async (
    orchReply: (n: number, body: any) => string,
    peers?: { id: string; baseUrl: string; token: string; label?: string }[],
    self?: { id: string; label?: string },
    approve?: string[],
  ) => {
    const seen = { orch: [] as any[], job: [] as string[] };
    process.env["ANTHROPIC_BASE_URL"] = await listen((body, raw) => {
      if (JSON.stringify(body.system ?? "").includes("JOBAGENT")) {
        seen.job.push(raw);
        return toolUse("toolu_j", "final_answer", { text: "Three flights.", artifacts: [] });
      }
      seen.orch.push(body);
      return orchReply(seen.orch.length, body);
    });
    const ends: any[] = [];
    const callback = `${await listen((body) => void ends.push(body))}/run-end?sig=s3cret`;
    const strut = await createStrut({
      workspace: new WorkspaceManager(dir),
      store: new MemoryRunStore(),
      serveUi: false,
      enableChat: false,
      scheduler: false,
      job: false,
      builder: false,
      // The wake (src/wake.ts) is its own test's: these count every request.
      orchestrator: { system: "HOSTSECTION: the person's chats are on their Mac.", wake: false, ...(approve ? { approve } : {}) },
      ...(peers ? { peers } : {}),
      ...(self ? { self } : {}),
    });
    await strut.workspace.publishWorkflow("job", "v1", {
      steps: [
        { id: "dir", type: "job/dir", config: {} },
        {
          id: "work",
          type: "agent",
          config: {
            cwd: "{{ dir.path }}", system: "JOBAGENT", prompt: "{{ input.prompt }}", session: "{{ $job }}", toolFilter: ["none"], reasoning: "{{ params.reasoning }}",
            schema: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
          },
        },
        { id: "result", type: "pack", config: { text: "{{ work.object.text }}" } },
      ],
      params: { reasoning: "medium" },
    });
    // A stand-in `builder` too: strut's dispatches to the peer when `peer` is set.
    await strut.workspace.publishWorkflow("builder", "v1", { steps: [{ id: "result", type: "pack", config: { text: "Built." } }] });
    /** Launch one turn; `extra` is more of the launch body (attachments). */
    const turn = async (input: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
      const res = await strut.app.request(`/workflows/${ORCHESTRATOR_WORKFLOW}/run`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input, callback: { url: callback }, ...extra }),
      });
      assert.equal(res.status, 202);
      const runId = ((await res.json()) as any).runId as string;
      return until(() => ends.find((e) => e.runId === runId));
    };
    return { strut, seen, ends, turn };
  };
  /** The text of a request's last user message. */
  const lastUser = (body: any) => JSON.stringify(body.messages.filter((m: any) => m.role === "user").at(-1));

  it("two turns in one session: the second starts a job and ends; the job's run.end reaches its callback; one prompt", async () => {
    const replies = [
      toolUse("toolu_1", "final_answer", { text: "Kate's birthday is 3 May.", artifacts: [] }),
      toolUse("toolu_2", "job_start", { prompt: "Find flights to Lisbon for 3 May", title: "Flights to Lisbon" }),
      toolUse("toolu_3", "final_answer", { text: "Started a job for the flights.", artifacts: [] }),
    ];
    const { strut, seen, ends, turn } = await boot((n) => replies[n - 1] ?? assert.fail(`unexpected orchestrator request #${n}`));
    const session = "peel/agent-1/dm";

    const first = await turn({ prompt: "When is Kate's birthday?", session, context: { line: "Thu 16 Oct 14:02, Europe/London. " } });
    assert.equal(first.workflow, ORCHESTRATOR_WORKFLOW);
    assert.equal(first.status, "success", JSON.stringify(first));
    assert.equal(first.output.text, "Kate's birthday is 3 May.");
    assert.equal(first.output.session.id, session);
    assert.ok(lastUser(seen.orch[0]).includes("Thu 16 Oct 14:02, Europe/London. When is Kate's birthday?"), "the host's line heads the prompt; no peers, no list");
    const system = JSON.stringify(seen.orch[0].system);
    assert.ok(system.includes("# Starting & Routing Jobs"), "strut's prompt");
    assert.ok(system.includes("HOSTSECTION"), "the host's section after it");
    const tools = seen.orch[0].tools.map((t: any) => t.name);
    assert.ok(tools.includes("job_start") && tools.includes("job_continue"), tools.join(","));
    assert.ok(!tools.some((t: string) => t.startsWith("memory_")), "no memory by default");
    assert.ok(!tools.includes("bash"), "no built-ins");

    // A revised prompt (a host's new section) between turns does not reach
    // the running session: its prompt is its first turn's.
    await seedOrchestratorWorkflow(strut.workspace, { system: "REVISED SECTION" });

    const second = await turn({ prompt: "Find me flights there for it", session, context: { line: "Thu 16 Oct 14:05, Europe/London. " } });
    assert.equal(second.status, "success", JSON.stringify(second));
    assert.equal(second.output.text, "Started a job for the flights.");
    assert.ok(JSON.stringify(seen.orch[1].messages).includes("Kate's birthday is 3 May."), "turn 2 continues the session");
    assert.deepEqual(seen.orch[1].system, seen.orch[0].system, "the system prompt is fixed within a session");
    assert.ok(!JSON.stringify(seen.orch[1].system).includes("REVISED"));

    const started = seen.orch[2].messages.at(-1).content.find((b: any) => b.type === "tool_result");
    const { job: jobId, runId: jobRun, callback: hasCallback } = JSON.parse(typeof started.content === "string" ? started.content : started.content[0].text);
    assert.equal(hasCallback, true);
    const jobEnd = await until(() => ends.find((e) => e.workflow === "job"));
    assert.equal(jobEnd.runId, jobRun);
    assert.equal(jobEnd.job, jobId);
    assert.equal(jobEnd.status, "success");
    assert.equal(jobEnd.output.text, "Three flights.");
    assert.ok(seen.job[0]!.includes("Find flights to Lisbon for 3 May"));
    assert.equal(seen.orch.length, 3, "the orchestrator never waited on the job");
  });
  it("a reply's `start` starts the job after the turn: ONE model call, the job inherits the callback, the result names the job", async () => {
    const { seen, ends, turn } = await boot(() =>
      toolUse("toolu_1", "final_answer", {
        text: "Looking into the flights.",
        start: { brief: "Find flights to Lisbon for 3 May", title: "Flights to Lisbon" },
        artifacts: [],
      }),
    );
    const first = await turn({ prompt: "flights to Lisbon?", session: "peel/agent-1/dm-s" });
    assert.equal(first.status, "success", JSON.stringify(first));
    assert.equal(first.output.text, "Looking into the flights.");
    assert.equal(seen.orch.length, 1, "no job/start tool call, so no second model call");
    const jobEnd = await until(() => ends.find((e) => e.workflow === "job"));
    assert.equal(jobEnd.status, "success");
    assert.equal(jobEnd.job, first.output.job, "the pack names the started job");
    assert.equal(jobEnd.runId, first.output.runId);
    assert.equal(jobEnd.startedBy?.runId, first.runId, "started by this turn, the callback the turn was launched with");
    assert.ok(seen.job[0]!.includes("Find flights to Lisbon for 3 May"));
  });
  /** The job run `start` launched, and its `run.start` as the job's log keeps it. */
  const startedJob = async (strut: any, ends: any[], workflow: string) => {
    const end = await until(() => ends.find((e) => e.workflow === workflow));
    const runStart = (strut.store.getEvents(workflow, end.runId) as any[]).find((e) => e.type === "run.start");
    return { end, runStart };
  };
  it("`start` carries `peer` to a build on another server, as job/start would", async () => {
    const { strut, ends, turn } = await boot(() =>
      toolUse("toolu_1", "final_answer", {
        text: "On it.",
        start: { brief: "Build a digest workflow", title: "Digest", kind: "Workflow Builder", peer: "acme-web" },
        artifacts: [],
      }),
    );
    const first = await turn({ prompt: "Build a digest on @acme-web", session: "peel/agent-1/dm-p" });
    assert.equal(first.status, "success", JSON.stringify(first));
    // A build on another server is that server's builder: this strut's
    // `builder` run dispatches there, and reads its own page.
    const { end, runStart } = await startedJob(strut, ends, "builder");
    assert.equal(end.runId, first.output.runId);
    assert.equal(runStart.input.peer, "acme-web");
    assert.equal(runStart.input.prompt, "Build a digest workflow");
    assert.equal(runStart.input.kind, undefined, "no kind is passed on to a builder");
  });
  it("`start` carries `repos` and THIS message's `attachments` to the job, which keeps its own copy of the file", async () => {
    const notes = "# Notes\nThe flaky test is in ci.yml.";
    const { strut, ends, turn } = await boot(() =>
      toolUse("toolu_1", "final_answer", {
        text: "Looking into it.",
        start: { brief: "Fix the flaky CI test", title: "Flaky CI", repos: ["https://github.com/acme/web"], attachments: ["notes.md"] },
        artifacts: [],
      }),
    );
    const first = await turn(
      { prompt: "fix the flaky test, see my notes", session: "peel/agent-1/dm-r" },
      { attachments: [{ name: "notes.md", mediaType: "text/markdown", data: Buffer.from(notes).toString("base64") }] },
    );
    assert.equal(first.status, "success", JSON.stringify(first));
    const { end, runStart } = await startedJob(strut, ends, "job");
    assert.equal(end.runId, first.output.runId);
    assert.deepEqual(runStart.input.repos, ["https://github.com/acme/web"]);
    assert.deepEqual(runStart.attachments, [{ name: "notes.md", mediaType: "text/markdown", size: Buffer.byteLength(notes), path: "attachments/notes.md" }]);
    assert.equal(await (await strut.app.request(`/artifacts/${end.runId}/attachments/notes.md`)).text(), notes);
  });
  it("`start` with kind Workflow Builder, here, is a JOB of that kind: one agent builds (plans/one-job-agent.md §5)", async () => {
    const { strut, ends, turn } = await boot(() =>
      toolUse("toolu_1", "final_answer", {
        text: "On it.",
        start: { brief: "Build a digest workflow", title: "Digest", kind: "Workflow Builder" },
        artifacts: [],
      }),
    );
    const first = await turn({ prompt: "build me a digest", session: "peel/agent-1/dm-k" });
    assert.equal(first.status, "success", JSON.stringify(first));
    assert.equal(first.output.startError, undefined);
    const { end, runStart } = await startedJob(strut, ends, "job");
    assert.equal(end.runId, first.output.runId);
    assert.equal(runStart.input.kind, "Workflow Builder");
    assert.equal(ends.filter((e) => e.workflow === "builder").length, 0, "the builder workflow is another server's door");
  });
  it("a `start` job/start refuses never fails the turn: the reply goes out saying the job did not start, with `startError`", async () => {
    const { turn, seen } = await boot(() =>
      toolUse("toolu_1", "final_answer", {
        text: "Looking into it.",
        start: { brief: "Read my notes", title: "Notes", attachments: ["from-yesterday.md"] },
        artifacts: [],
      }),
    );
    const ended = await turn({ prompt: "use the notes I sent yesterday", session: "peel/agent-1/dm-e" });
    assert.equal(ended.status, "success", JSON.stringify(ended));
    assert.match(ended.output.startError, /from-yesterday\.md/);
    assert.match(ended.output.text, /^Looking into it\. \(The job did not start: .*from-yesterday\.md/);
    assert.equal(ended.output.job, undefined);
    assert.equal(seen.job.length, 0);
  });
  it("without `start` the job step is skipped and the result carries no job", async () => {
    const { turn, seen } = await boot(() => toolUse("toolu_1", "final_answer", { text: "Kate's birthday is 3 May.", artifacts: [] }));
    const ended = await turn({ prompt: "when is Kate's birthday?", session: "peel/agent-1/dm-n" });
    assert.equal(ended.status, "success", JSON.stringify(ended));
    assert.equal(ended.output.job, undefined);
    assert.equal(seen.job.length, 0);
  });
  it("per-launch knobs: params.model, params.reasoning and params.stream ride on a launch (no grant guard); the voice line heads the turn's prompt, never the system prompt; deltas stay in the log, off the sink", async () => {
    const { strut, seen, turn } = await boot(() => toolUse("toolu_1", "final_answer", { text: "Sure thing.", artifacts: [] }));
    // The default launch: the template's own model and reasoning.
    await turn({ prompt: "hi", session: "peel/agent-1/dm-k1" });
    const base = seen.orch[0];
    assert.equal(base.model, "claude-sonnet-5-5");

    const res = await strut.app.request(`/workflows/${ORCHESTRATOR_WORKFLOW}/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        input: { prompt: "what's on today?", session: "peel/agent-1/dm-k2", context: { line: "On a voice call: answer in a sentence or two. " } },
        params: { model: "claude-haiku-4-5", reasoning: "none", stream: true },
      }),
    });
    assert.equal(res.status, 202, "a knob is not a grant");
    const runId = ((await res.json()) as any).runId as string;
    const end = await until(() => (strut as any).store.getSummary?.(ORCHESTRATOR_WORKFLOW, runId));
    assert.equal(end.status, "success", JSON.stringify(end));
    const body = seen.orch[1];
    assert.equal(body.model, "claude-haiku-4-5");
    assert.deepEqual(base.output_config, { effort: "medium" }, "the default is what the turn always ran at");
    assert.deepEqual(body.thinking, { type: "disabled" }, "reasoning none: no thinking");
    assert.ok(lastUser(body).includes("On a voice call: answer in a sentence or two. what's on today?"));
    assert.ok(!JSON.stringify(body.system).includes("On a voice call"), "the line is the turn's, not the session's frozen system prompt");
    const events = (strut as any).store.getEvents(ORCHESTRATOR_WORKFLOW, runId);
    const deltas = events.filter((e: any) => e.type === "reply.delta");
    assert.equal(deltas.map((d: any) => d.text).join(""), "Sure thing.");
    assert.ok(deltas.every((d: any) => d.path === `${ORCHESTRATOR_WORKFLOW}/turn`));
  });
  it("a conversation's effort is its first turn's: a later turn's knob does not change it, and the job a turn starts runs at it", async () => {
    const replies = [
      toolUse("toolu_1", "final_answer", { text: "Hi.", artifacts: [] }),
      toolUse("toolu_2", "final_answer", { text: "On it.", start: { brief: "Find flights", title: "Flights" }, artifacts: [] }),
    ];
    const { seen, ends, turn } = await boot((n) => replies[n - 1] ?? assert.fail(`unexpected orchestrator request #${n}`));
    const session = "peel/agent-1/dm-effort";
    assert.equal((await turn({ prompt: "hi", session }, { params: { reasoning: "high" } })).status, "success");
    const second = await turn({ prompt: "find flights", session }, { params: { reasoning: "low" } });
    assert.equal(second.status, "success", JSON.stringify(second));
    assert.deepEqual(seen.orch.map((b) => b.output_config), [{ effort: "high" }, { effort: "high" }], "the second turn's `low` is not the conversation's");
    const jobEnd = await until(() => ends.find((e) => e.workflow === "job"));
    assert.equal(jobEnd.status, "success", JSON.stringify(jobEnd));
    assert.deepEqual(JSON.parse(seen.job[0]!).output_config, { effort: "high" }, "the job runs at the conversation's effort");
  });
  it("each turn's message lists the peers it can ask, by id and label, so a label finds the id and a peer added mid-session is known", async () => {
    const { seen, turn } = await boot(
      () => toolUse("toolu_p", "final_answer", { text: "Asked.", artifacts: [] }),
      [{ id: "hive", baseUrl: "http://127.0.0.1:9", token: "t", label: "Stakwork" }, { id: "senza-backend", baseUrl: "http://127.0.0.1:9", token: "t" }],
    );
    const ended = await turn({ prompt: "ask stakwork how the app works", session: "peel/agent-1/dm-p", context: { line: "Fri 23 Oct 18:52, GMT+1. " } });
    assert.equal(ended.status, "success", JSON.stringify(ended));
    assert.ok(
      lastUser(seen.orch[0]).includes("Fri 23 Oct 18:52, GMT+1. Servers you can ask: @hive (Stakwork), @senza-backend. ask stakwork how the app works"),
      lastUser(seen.orch[0]),
    );
  });
  it("a host that gates strut/run-workflow (Peel): the assistant asks the person's own assistant on a linked server with no card, and has its answer in the turn; another workflow there is a card", async () => {
    const thereDir = await mkdtemp(join(tmpdir(), "orch-there-"));
    const there = await createStrut({ workspace: new WorkspaceManager(thereDir), store: new MemoryRunStore(), serveUi: false, enableChat: false, scheduler: false, job: false, orchestrator: false, builder: false, views: false, jamie: false, knowledge: false, earnings: false });
    try {
      await there.workspace.publishWorkflow("orchestrator", "v1", { peer: "person", steps: [{ id: "result", type: "pack", config: { text: "Two alerts are open, {{ input.session }}." } }] });
      await there.workspace.publishWorkflow("explore", "v1", { peer: true, steps: [{ id: "result", type: "pack", config: { text: "explored" } }] });
      const baseUrl = `http://127.0.0.1:${await there.listen(0, "127.0.0.1")}`;
      const token = personToken("ann", undefined, { secret: "theirs, never ours" })!.token;
      const replies = [
        toolUse("toolu_a", "strut_run_workflow", { peer: "dev", workflow: "orchestrator", input: { prompt: "How are the alerts?", session: "ann/dm" } }),
        toolUse("toolu_b", "strut_run_workflow", { peer: "dev", workflow: "explore", input: { question: "q" } }),
        toolUse("toolu_c", "final_answer", { text: "Two are open.", artifacts: [] }),
      ];
      const { strut, seen, turn } = await boot((n) => replies[n - 1] ?? assert.fail(`unexpected request #${n}`), [{ id: "dev", baseUrl, token, label: "dev" }], undefined, ["strut/run-workflow"]);
      const ended = await turn({ prompt: "ask @dev how the alerts are going", session: "peel/agent-1/dm-ask" });
      assert.equal(ended.status, "success", JSON.stringify(ended));
      const answers = (body: any) => JSON.stringify(body.messages.at(-1));
      assert.match(answers(seen.orch[1]), /Two alerts are open, ann\/dm\./, "the answer is the call's result, in the same turn");
      assert.match(answers(seen.orch[2]), /\\"status\\":\\"pending\\"/);
      const { proposals } = (await (await strut.app.request("/proposals")).json()) as { proposals: Array<{ title: string }> };
      assert.deepEqual(proposals.map((p) => p.title), ["Run explore on @dev"], "the question made no card");
      assert.equal((await there.store.listRuns("orchestrator")).length, 1);
      assert.equal((await there.store.listRuns("explore")).length, 0, "nothing else reached the server");
    } finally {
      await there.close();
      await rm(thereDir, { recursive: true, force: true });
    }
  });
  it("with a self record, this server is named first and the list is the others, so a host's own `@<slug>` before the message reads as this one", async () => {
    const { seen, turn } = await boot(
      () => toolUse("toolu_s", "final_answer", { text: "Looked.", artifacts: [] }),
      [{ id: "hive", baseUrl: "http://127.0.0.1:9", token: "t", label: "Stakwork" }],
      { id: "acme-web", label: "Acme Web" },
    );
    const ended = await turn({ prompt: "@acme-web\nhow does login work", session: "jamie-conv-1", context: { line: "Fri 23 Oct 18:52, Europe/London. " } });
    assert.equal(ended.status, "success", JSON.stringify(ended));
    assert.ok(
      lastUser(seen.orch[0]).includes(
        "Fri 23 Oct 18:52, Europe/London. This server is @acme-web (Acme Web). Other servers you can ask: @hive (Stakwork). @acme-web\\nhow does login work",
      ),
      lastUser(seen.orch[0]),
    );
  });
});

for (const tb of testBackends()) {
  describe(`orchestrator Lingo lookup (${tb.name})`, { skip: tb.skip }, () => {
    let b: GraphBackend;
    let workDir = "";

    before(async () => {
      b = await tb.open();
      if (b.kind === "neo4j") {
        await tb.wipe(b);
        await seedStrutDomain(b);
      }
      await seedConceptSchema(b);
      workDir = await mkdtemp(join(tmpdir(), "orch-lingo-"));
    });
    after(async () => {
      await tb.close(b);
      await rm(workDir, { recursive: true, force: true });
    });
    beforeEach(async () => {
      await tb.clear(b);
      const ctx = { runId: "seed", path: "seed/add", workflow: "seed", scope: {}, input: undefined, emit: async () => {}, services: { graph: b } } as unknown as StepContext;
      await dictationAdd.run(dictationAdd.input.parse({ heard: "stadium", written: "Stadeum" }), ctx);
      await dictationAdd.run(dictationAdd.input.parse({ heard: "stret", written: "Strut" }), ctx);
      await dictationAdd.run(dictationAdd.input.parse({ heard: "stack work", written: "Stakwork" }), ctx);
    });

    const runOrchestratorTurn = async (
      prompt: string,
      opts: {
        prepared?: { brief: string; title: string; from?: string };
        wake?: { runId: string; job?: string };
        graph?: GraphBackend | null;
        unknownTerms?: Array<{ word: string; suggestion?: string }>;
      } = {},
    ) => {
      const flow = flowFromYaml(ORCHESTRATOR_WORKFLOW, "v1", await orchestratorWorkflowYaml());
      const base = await createRegistry([]);
      const captured: Array<{ prompt: string; message: string; reply?: unknown; schema?: any }> = [];
      const agentStub = defineStep({
        type: "agent",
        input: z.any(),
        output: z.any(),
        async run(cfg: any) {
          captured.push({ prompt: cfg.prompt, message: cfg.message, reply: cfg.reply, schema: cfg.schema });
          return {
            text: "ok",
            object: {
              text: "ok",
              artifacts: [],
              ...(opts.unknownTerms ? { unknownTerms: opts.unknownTerms } : {}),
            },
            cost: 0,
            session: { id: cfg.session ?? "s" },
          };
        },
      });
      const events: RunEvent[] = [];
      const services = {
        ...(opts.graph === null ? {} : { graph: opts.graph ?? b }),
        artifacts: { dir: async () => workDir },
      };
      const res = await runWorkflow(
        flow,
        { prompt, session: "s-lingo", context: { line: "Mon 28 Dec 10:00. " } },
        { ...base, agent: agentStub },
        {
          services: services as never,
          ...(opts.prepared ? { prepared: opts.prepared } : {}),
          ...(opts.wake ? { wake: opts.wake } : {}),
          onEvent: (e) => void events.push(e),
        },
      );
      assert.equal(res.status, "success", JSON.stringify(res.error));
      const lingoEvent = events.find((e) => e.type === "step.end" && e.path.endsWith("/lingo"));
      return { res, turn: captured[0]!, lingoEvent };
    };

    it("rewrites single-word and multi-word Lingo pairs with autocorrection footnotes and zero model calls while preserving verbatim input in message", async () => {
      const original = "Ask stack work about stadium and stret deployments.";
      const { turn, lingoEvent } = await runOrchestratorTurn(original);
      const expected =
        "Ask Stakwork (autocorrection, user originally typed: stack work) about Stadeum (autocorrection, user originally typed: stadium) and Strut (autocorrection, user originally typed: stret) deployments.";
      assert.equal(turn.prompt, `Mon 28 Dec 10:00. ${expected}`);
      assert.equal(turn.message, original);
      assert.ok(lingoEvent && lingoEvent.type === "step.end");
      const out = lingoEvent.output as { lines: Array<{ text: string }>; changes: Array<{ heard: string; written: string }>; words: string[] };
      assert.equal(out.lines[0]?.text, expected);
      assert.deepEqual(out.changes.map((c) => [c.heard, c.written]), [
        ["stack work", "Stakwork"],
        ["stadium", "Stadeum"],
        ["stret", "Strut"],
      ]);
      assert.deepEqual(out.words, ["Stadeum", "Stakwork", "Strut"]);
    });

    it("leaves fenced code blocks, inline code, URLs, and slash-separated paths untouched", async () => {
      const original = "Fix stadium in `stadium/config` and https://stadium.example.com/stret/app plus:\n```\nconst x = 'stack work stadium';\n```";
      const { turn } = await runOrchestratorTurn(original);
      assert.equal(
        turn.prompt,
        "Mon 28 Dec 10:00. Fix Stadeum (autocorrection, user originally typed: stadium) in `stadium/config` and https://stadium.example.com/stret/app plus:\n```\nconst x = 'stack work stadium';\n```",
      );
      assert.equal(turn.message, original);
    });

    it("skips lingo/correct on $prepared workflow-started turns", async () => {
      const original = "Check stadium and stack work.";
      const { turn, lingoEvent } = await runOrchestratorTurn(original, {
        prepared: { brief: "Do the work", title: "Work", from: "pkg/flow" },
      });
      assert.equal(lingoEvent, undefined, "lingo step is skipped on $prepared turns");
      assert.ok(turn.prompt.includes("<<<message\nCheck stadium and stack work.\n>>>"), turn.prompt);
      assert.ok(!turn.prompt.includes("Stadeum"), "prepared message is not rewritten");
      assert.equal(turn.message, original);
    });

    it("skips lingo/correct on job $wake turns", async () => {
      const wakeMsg = "You were invoked because job `j-1` (\"Check stadium\") has finished its turn.\n<<<job reply\nLooked at stadium and stack work.\n>>>";
      const { turn, lingoEvent } = await runOrchestratorTurn(wakeMsg, {
        wake: { runId: "r-job-1", job: "j-1" },
      });
      assert.equal(lingoEvent, undefined, "lingo step is skipped on $wake turns");
      assert.equal(turn.prompt, `Mon 28 Dec 10:00. ${wakeMsg}`);
      assert.equal(turn.message, wakeMsg);
    });

    it("passes the original prompt through cleanly when no graph is attached", async () => {
      const original = "Ask stack work about stadium.";
      const { turn, lingoEvent } = await runOrchestratorTurn(original, { graph: null });
      assert.equal(turn.prompt, `Mon 28 Dec 10:00. ${original}`);
      assert.equal(turn.message, original);
      assert.ok(lingoEvent && lingoEvent.type === "step.end");
    });

    it("declares optional unknownTerms on turn schema and passes it through the result pack", async () => {
      const flagged = [{ word: "Zorbex", suggestion: "Internal deployment tool" }];
      const { res, turn } = await runOrchestratorTurn("Check Zorbex status", { unknownTerms: flagged });
      const props = turn.schema?.properties;
      assert.ok(props?.unknownTerms, "turn schema declares unknownTerms");
      assert.ok(!turn.schema?.required?.includes("unknownTerms"), "unknownTerms is optional");
      assert.deepEqual((res.output as { unknownTerms?: unknown })?.unknownTerms, flagged);

      const { res: resNone } = await runOrchestratorTurn("Check status");
      assert.equal((resNone.output as { unknownTerms?: unknown })?.unknownTerms, undefined);
    });
  });
}

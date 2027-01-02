import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStrut, type Strut } from "../createStrut.js";
import { hostConfigFromEnv } from "../server.js";
import { MemoryRunStore } from "../store.js";
import { FileWorkspaceStore, WorkspaceManager } from "../workspace.js";
import { appIdentity } from "../auth.js";
import { kitForTests } from "../test-util/app-kit.js";
import { treeHash } from "../version.js";
import { createRegistry } from "../steps/registry.js";
import type { StepRegistry } from "../core.js";
import type { GraphBackend } from "../graph/backend.js";
import { GraphWorkspaceStore } from "../graph/workspace-store.js";
import { createNodeSchema } from "../graph/schema-crud.js";
import { testBackends } from "../graph/test-util.js";
import type { KitLocation } from "./kit.js";
import { STEP_RUN_TOOL, buildAppTools } from "./tools.js";
import { KNOWLEDGE_APP, KNOWLEDGE_DIR, seedKnowledgeApp } from "./knowledge-seed.js";
import { VIEWS_APP } from "./views-seed.js";
import { buildTree, conceptOf, hasDocs, opening, parentsByName, pathToRoot, reach, rowKey, visibleRows, type Concept } from "./knowledge/src/lib/tree.js";
import {
  canGoBack,
  canGoForward,
  emptyHistory,
  isEditableTarget,
  jumpHistory,
  pushHistory,
  removeHistoryItem,
  removeHistoryWhere,
  stepHistory,
  updateHistoryItem,
  visibleTrail,
} from "./knowledge/src/lib/history.js";
import {
  activeChildSchemas,
  canConfirmSchemaDelete,
  schemaDeleteGuard,
  schemaProtection as uiSchemaProtection,
} from "./knowledge/src/lib/schema-delete.js";
import { groupEdgeTypes, groupLinks, isSystemType, linkLabel, matchEdgeTypes, matchNodeTypes, orderTypes, parseSearchQuery, textOf, typeDescription, typePlural } from "./knowledge/src/lib/ontology.js";
import {
  countDerivedClaims,
  extractCollectorWorkflows,
  formatDuration,
  formatRelativeTime,
  formatUsd,
  normalizeTimestamp,
  parseClaimTypes,
  parseSubjectKinds,
  summarizeTemplateRuns,
} from "./knowledge/src/lib/claim-template.js";
import {
  buildRawOntology,
  edgesForSchema,
  filterRawSchemas,
  formatRawValue,
  layoutOntologyGraph,
  rawCoreProperties,
} from "./knowledge/src/lib/raw-ontology.js";
import {
  attrLabel, buildCreateData, buildEditPayload, conceptMeta, displayAttributes, editableFields, formatAttrValue, formatConceptTime, initialDraft, isSystemAttribute, parseAttrValue,
} from "./knowledge/src/lib/attributes.js";
import { isHttpUrl, isRichAttribute, looksLikeMarkdown, parseJsonValue, uniformTableColumns } from "./knowledge/src/lib/content.js";
import { momentOf } from "./knowledge/src/lib/moments.js";
import { leftRows, type TrialView } from "./knowledge/src/lib/experiments.js";
import {
  byStatus, changesByConcept, claimsUnavailable, conceptOfChange, evidenceLine, waitingAcross, waitingWords, DREAM, type PageClaim, type PendingChange,
} from "./knowledge/src/lib/learning.js";
import { cycleSpan, cycleWords, cyclesFor, cyclesUnavailable, runsOf, CYCLES_STEP, type DreamCycle } from "./knowledge/src/lib/cycles.js";
import {
  DEFAULT_ROW_LIMIT,
  QUERY_STEP,
  ROW_LIMIT_OPTIONS,
  classifyQueryError,
  formatElapsed,
  formatRowSummary,
  isRunShortcut,
  parseQueryParams,
} from "./knowledge/src/lib/query.js";
import {
  DEFAULT_ROW_LIMIT,
  QUERY_STEP,
  ROW_LIMIT_OPTIONS,
  classifyQueryError,
  formatElapsed,
  formatRowSummary,
  isRunShortcut,
  parseQueryParams,
} from "./knowledge/src/lib/query.js";
import {
  DOTS_MAX, allSamples, askOf, capped, caseFor, caseLabel, costWords, countedOn, drawnOf, durationWords, heldOf, messageOf, outcomeOf, replyOf, runningWords, samplesOf, speakerLabel, spendOf, spendWords, tally, tallyWords, unopenedOf, unopenedWords, useLabel, verdictOf, workflowFor, type Sample,
} from "./knowledge/src/lib/checks.js";
import { readDiff, readLog, readPage, readProposalEntry } from "./views/src/lib/history.js";
import { foldConceptDiff } from "../../kit/src/folds/concept-diff.js";

/**
 * `strut/knowledge` (plans/knowledge-app.md): the org's knowledge as a
 * first-party app strut ships — the tree it draws (roots, the unplaced,
 * several parents, cycles, paths, open rows), the ontology and links it
 * lists (which types, how a link reads), its seed beside strut/views,
 * its place in `GET /apps`, and the graph steps its page calls on a real
 * (Ladybug) graph through the app door.
 */

const c = (id: string, name = id, docs: string | null = null): Concept => ({ id, name, description: null, docs, repo: null, file: null, seeded: false, seededRepo: null });
const edge = (source: string, target: string, edge_type = "PARENT_OF") => ({ source, target, edge_type });

describe("strut/knowledge: selection history and arrow navigation", () => {
  const n = (ref_id: string, name = ref_id) => ({ ref_id, node_type: "Concept", name });

  it("tracks back/forward stack: push appends, stepping moves cursor without duplicating, pushing after back clears forward entries", () => {
    let h = emptyHistory<{ ref_id: string; node_type: string; name: string }>();
    assert.equal(canGoBack(h), false);
    assert.equal(canGoForward(h), false);
    assert.equal(stepHistory(h, -1), null);
    assert.equal(stepHistory(h, 1), null);

    h = pushHistory(h, n("a", "Alpha"));
    h = pushHistory(h, n("b", "Beta"));
    h = pushHistory(h, n("c", "Gamma"));
    assert.deepEqual(h.entries.map((x) => x.ref_id), ["a", "b", "c"]);
    assert.equal(h.index, 2);
    assert.equal(canGoBack(h), true);
    assert.equal(canGoForward(h), false);

    // Re-selecting the active node does not duplicate it.
    const same = pushHistory(h, n("c", "Gamma"));
    assert.deepEqual(same.entries.map((x) => x.ref_id), ["a", "b", "c"]);
    assert.equal(same.index, 2);

    // Stepping back twice moves cursor without mutating entries.
    const back1 = stepHistory(h, -1)!;
    assert.equal(back1.item.ref_id, "b");
    assert.equal(back1.history.index, 1);
    assert.equal(canGoBack(back1.history), true);
    assert.equal(canGoForward(back1.history), true);

    const back2 = stepHistory(back1.history, -1)!;
    assert.equal(back2.item.ref_id, "a");
    assert.equal(back2.history.index, 0);
    assert.equal(canGoBack(back2.history), false);
    assert.equal(stepHistory(back2.history, -1), null);

    // Stepping forward returns to b without duplicating.
    const fwd1 = stepHistory(back2.history, 1)!;
    assert.equal(fwd1.item.ref_id, "b");
    assert.deepEqual(fwd1.history.entries.map((x) => x.ref_id), ["a", "b", "c"]);
    assert.equal(fwd1.history.index, 1);

    // Selecting a new node from the middle clears forward entries ("c").
    const branched = pushHistory(fwd1.history, n("d", "Delta"));
    assert.deepEqual(branched.entries.map((x) => x.ref_id), ["a", "b", "d"]);
    assert.equal(branched.index, 2);
    assert.equal(canGoForward(branched), false);
  });

  it("caps history length, supports jump/update/remove, and slices a visible trail window around cursor", () => {
    let h = emptyHistory<{ ref_id: string; node_type: string; name: string }>();
    for (const id of ["n1", "n2", "n3", "n4", "n5"]) h = pushHistory(h, n(id), 4);
    assert.deepEqual(h.entries.map((x) => x.ref_id), ["n2", "n3", "n4", "n5"]);
    assert.equal(h.index, 3);

    // Jump to index 1 keeps forward entries intact.
    const jumped = jumpHistory(h, 1)!;
    assert.equal(jumped.item.ref_id, "n3");
    assert.equal(jumped.history.index, 1);
    assert.equal(canGoForward(jumped.history), true);

    // Window around cursor shows entries including active index.
    assert.deepEqual(
      visibleTrail(jumped.history, 3).map((x) => [x.item.ref_id, x.index]),
      [["n2", 0], ["n3", 1], ["n4", 2]],
    );

    // Update replaces metadata in place.
    const updated = updateHistoryItem(jumped.history, n("n3", "Renamed"));
    assert.equal(updated.entries[1]!.name, "Renamed");

    // Removing the active node lands on the previous neighbour.
    const removed = removeHistoryItem(updated, "n3");
    assert.deepEqual(removed.history.entries.map((x) => x.ref_id), ["n2", "n4", "n5"]);
    assert.equal(removed.current?.ref_id, "n2");
    assert.equal(removed.history.index, 0);
  });

  it("detects editable targets so arrow keys are ignored while typing", () => {
    assert.equal(isEditableTarget(null), false);
    assert.equal(isEditableTarget({ tagName: "DIV" }), false);
    assert.equal(isEditableTarget({ tagName: "BUTTON" }), false);
    assert.equal(isEditableTarget({ tagName: "INPUT" }), true);
    assert.equal(isEditableTarget({ tagName: "textarea" }), true);
    assert.equal(isEditableTarget({ tagName: "SELECT" }), true);
    assert.equal(isEditableTarget({ tagName: "DIV", isContentEditable: true }), true);
    assert.equal(isEditableTarget({ tagName: "DIV", getAttribute: (k) => (k === "contenteditable" ? "true" : null) }), true);
    assert.equal(isEditableTarget({ tagName: "SPAN", closest: () => ({ tagName: "DIV" }) }), true);
  });
});

describe("strut/knowledge: the tree", () => {
  // Codebase ─┬─ strut ─┬─ Apps ── Jamie
  //           │         └─ Graph
  //           └─ hive ──── Apps (a second parent)
  // People ─── Tom          Loose (no tree)
  const tree = buildTree(
    [c("cb", "Codebase"), c("st", "strut"), c("hv", "hive"), c("ap", "Apps"), c("jm", "Jamie"), c("gr", "Graph"), c("pe", "People"), c("tm", "Tom"), c("lo", "Loose")],
    [edge("cb", "st"), edge("cb", "hv"), edge("st", "ap"), edge("hv", "ap"), edge("ap", "jm"), edge("st", "gr"), edge("pe", "tm"), edge("cb", "lo", "MENTIONS"), edge("st", "nowhere")],
  );

  it("roots have children and no parent, biggest first; a concept with neither is unplaced; only PARENT_OF between known concepts counts", () => {
    assert.deepEqual(tree.roots, ["cb", "pe"]);
    assert.deepEqual(tree.unplaced, ["lo"], "MENTIONS makes no tree");
    assert.deepEqual(tree.children["st"], ["ap", "gr"], "by name; the edge to a node not read is left out");
    assert.deepEqual(tree.parents["ap"], ["hv", "st"]);
    assert.deepEqual([...reach(tree, "cb")].sort(), ["ap", "gr", "hv", "jm", "st"]);
  });

  it("a path runs from a root through the first parent; an unknown id has none; a cycle stops", () => {
    assert.deepEqual(pathToRoot(tree, "jm"), ["cb", "hv", "ap", "jm"]);
    assert.deepEqual(pathToRoot(tree, "cb"), ["cb"]);
    assert.equal(pathToRoot(tree, "zz"), null);
    const loop = buildTree([c("a"), c("b"), c("r")], [edge("a", "b"), edge("b", "a"), edge("r", "a")]);
    assert.deepEqual(pathToRoot(loop, "b"), ["r", "a", "b"]);
    assert.deepEqual(loop.roots, ["r"]);
    const rows = visibleRows(loop, new Set(["r", "r/a", "r/a/b"]));
    assert.deepEqual(rows.map((r) => r.key), ["r", "r/a", "r/a/b"], "the node met again is not drawn twice");
  });

  it("rows: each root, and under every open row its children; a concept with two parents is a row under each", () => {
    assert.deepEqual(visibleRows(tree, new Set()).map((r) => r.key), ["cb", "pe"]);
    const open = new Set(["cb", "cb/st", "cb/hv", "cb/hv/ap"]);
    const rows = visibleRows(tree, open);
    assert.deepEqual(rows.map((r) => [r.key, r.depth, r.childCount, r.open]), [
      ["cb", 0, 2, true],
      ["cb/hv", 1, 1, true],
      ["cb/hv/ap", 2, 1, true],
      ["cb/hv/ap/jm", 3, 0, false],
      ["cb/st", 1, 2, true],
      ["cb/st/ap", 2, 1, false],
      ["cb/st/gr", 2, 0, false],
      ["pe", 0, 1, false],
    ]);
    assert.deepEqual(opening(["cb", "hv", "ap", "jm"]), ["cb", "cb/hv", "cb/hv/ap"], "the rows to open so jm shows");
    assert.equal(rowKey(["cb", "st"]), "cb/st");
  });

  it("a node's fields: name, blank text as none, docs counted only when there is something to read", () => {
    const n = conceptOf({ ref_id: "abcdef123456", properties: { name: "Apps", description: "  ", docs: "# Apps\n\nWhat strut ships.", repo: "stakwork/strut" }, seeded: true, seededRepo: "github.com/stakwork/strut" });
    assert.deepEqual(n, { id: "abcdef123456", name: "Apps", description: null, docs: "# Apps\n\nWhat strut ships.", repo: "stakwork/strut", file: null, seeded: true, seededRepo: "github.com/stakwork/strut" });
    assert.equal(conceptOf({ ref_id: "abcdef123456" }).name, "abcdef12");
    assert.equal(conceptOf({ ref_id: "abcdef123456" }).seeded, false);
    assert.equal(hasDocs(n), true);
    assert.equal(hasDocs(c("x", "x", "short")), false);
  });
});

describe("strut/knowledge: the ontology and a node's links", () => {
  it("lists every type in the ontology (including built-in and empty types), Concept first then the biggest then alphabetical", () => {
    const t = (type: string, count: number) => ({ type, description: "", count });
    assert.deepEqual(
      orderTypes([t("Person", 4), t("StrutRun", 90), t("Concept", 12), t("Document", 43), t("Claim", 7), t("Decision", 0), t("Feature", 4)]).map((x) => x.type),
      ["Concept", "StrutRun", "Document", "Claim", "Feature", "Person", "Decision"],
    );
    assert.equal(isSystemType("StrutWorkflowVersion"), true);
    assert.equal(isSystemType("EdgeText"), true);
    assert.equal(isSystemType("Person"), false);
    assert.equal(typeDescription("?string"), "", "an attribute spec says nothing to a reader");
    assert.equal(typeDescription("Declared by the app strut/canvas (app.yaml data.graph)."), "");
    assert.equal(typeDescription("A written document"), "A written document");
    assert.deepEqual(["Concept", "Person", "Process", "Policy", "Day"].map(typePlural), ["Concepts", "People", "Processes", "Policies", "Days"]);
  });

  it("groups a node's neighbours by edge and direction, each read from this node; strut's own nodes left out, a node once per group", () => {
    const n = (ref_id: string, node_type: string, edge_type: string, direction: "forward" | "reverse") => ({ ref_id, node_type, name: ref_id, edge_type, direction });
    const groups = groupLinks([
      n("auth", "Concept", "OWNS", "forward"),
      n("billing", "Concept", "OWNS", "forward"),
      n("billing", "Concept", "OWNS", "forward"),
      n("rfc", "Document", "AUTHORED", "forward"),
      n("run1", "StrutRun", "TOUCHED", "reverse"),
      n("x", "Thing", "CITES", "reverse"),
    ]);
    assert.deepEqual(groups.map((g) => [g.label, g.nodes.map((m) => m.ref_id)]), [
      ["Owns", ["auth", "billing"]],
      ["Cites (from)", ["x"]],
      ["Wrote", ["rfc"]],
    ]);
    assert.equal(linkLabel("PARENT_OF", "forward"), "Children");
    assert.equal(linkLabel("PARENT_OF", "reverse"), "Parents");
    assert.equal(linkLabel("WORKS_AT", "forward"), "Works at");
    assert.equal(linkLabel("MISHEARING_OF", "forward"), "Mishearing of");
    assert.equal(linkLabel("MISHEARING_OF", "reverse"), "Mishearings");

    // Dictation mishearings appear under Mishearings / Mishearing of while other system types stay filtered out.
    assert.equal(isSystemType("Lingo"), false);
    assert.equal(isSystemType("Mishearing"), true);
    assert.equal(isSystemType("Usage"), true, "how much each app is used (src/usage.ts)");
    const lingoGroups = groupLinks([
      n("m1", "Mishearing", "MISHEARING_OF", "reverse"),
      n("m2", "Mishearing", "MISHEARING_OF", "reverse"),
      n("c1", "Claim", "ABOUT", "reverse"),
    ]);
    assert.deepEqual(lingoGroups.map((g) => [g.label, g.nodes.map((m) => m.ref_id)]), [
      ["Mishearings", ["m1", "m2"]],
    ]);
    const mishearingGroups = groupLinks([
      n("l1", "Lingo", "MISHEARING_OF", "forward"),
    ]);
    assert.deepEqual(mishearingGroups.map((g) => [g.label, g.nodes.map((m) => m.ref_id)]), [
      ["Mishearing of", ["l1"]],
    ]);

    // USES_WORKFLOW links to StrutWorkflow are surfaced while other Strut* system links stay hidden.
    assert.equal(linkLabel("USES_WORKFLOW", "forward"), "Uses workflow");
    assert.equal(linkLabel("USES_WORKFLOW", "reverse"), "Used by");
    const templateGroups = groupLinks([
      n("wf1", "StrutWorkflow", "USES_WORKFLOW", "forward"),
      n("c1", "Claim", "DERIVED_FROM", "reverse"),
      n("r1", "StrutRun", "IN_RUN", "reverse"),
    ]);
    assert.deepEqual(templateGroups.map((g) => [g.label, g.nodes.map((m) => m.ref_id)]), [
      ["Uses workflow", ["wf1"]],
    ]);
  });

  it("parses ClaimTemplate claim types, subject kinds, workflows, and derives live run/cost telemetry from StrutRun nodes", () => {
    assert.deepEqual(parseClaimTypes("deterministic"), [{ key: "deterministic", label: "Deterministic" }]);
    assert.deepEqual(parseClaimTypes('["ui_journey","data_log","ui_journey"]'), [
      { key: "ui_journey", label: "UI Journey" },
      { key: "data_log", label: "Data / Log" },
    ]);
    assert.deepEqual(parseClaimTypes("behavioral, custom_check"), [
      { key: "behavioral", label: "Behavioral" },
      { key: "custom_check", label: "Custom Check" },
    ]);
    assert.deepEqual(parseClaimTypes(undefined), []);

    assert.deepEqual(parseSubjectKinds('["StrutWorkflow","StrutStep","StrutWorkflow"]'), ["StrutWorkflow", "StrutStep"]);
    assert.deepEqual(parseSubjectKinds(["StrutApp", "StrutJob"]), ["StrutApp", "StrutJob"]);
    assert.deepEqual(parseSubjectKinds(null), []);

    const neighbors = [
      { ref_id: "wf-1", node_type: "StrutWorkflow", name: "collect-deterministic", edge_type: "USES_WORKFLOW", direction: "forward" as const },
      { ref_id: "wf-1", node_type: "StrutWorkflow", name: "collect-deterministic", edge_type: "USES_WORKFLOW", direction: "forward" as const },
      { ref_id: "cl-1", node_type: "Claim", name: "c1", edge_type: "DERIVED_FROM", direction: "reverse" as const },
      { ref_id: "cl-2", node_type: "Claim", name: "c2", edge_type: "DERIVED_FROM", direction: "reverse" as const },
    ];
    assert.deepEqual(extractCollectorWorkflows(neighbors).map((w) => w.name), ["collect-deterministic"]);
    assert.equal(countDerivedClaims(neighbors), 2);

    assert.equal(normalizeTimestamp(1700000000), 1700000000000);
    assert.equal(normalizeTimestamp("2027-01-01T12:00:00.000Z"), Date.parse("2027-01-01T12:00:00.000Z"));
    assert.equal(normalizeTimestamp(null), null);

    const summary = summarizeTemplateRuns(
      [
        {
          ref_id: "r-old",
          properties: {
            run_id: "run-1",
            workflow_name: "collect-deterministic",
            run_status: "error",
            started_at: "2027-01-01T10:00:00.000Z",
            duration_ms: 1500,
            cost_usd: 0.0025,
            error_message: "exit code 1",
          },
        },
        {
          ref_id: "r-new",
          properties: {
            run_id: "run-2",
            workflow_name: "collect-deterministic",
            run_status: "completed",
            started_at: "2027-01-01T12:00:00.000Z",
            duration_ms: 420,
            cost_usd: 0.0075,
            summary: "All checks passed",
          },
        },
      ],
      10,
      5,
    );
    assert.equal(summary.totalRuns, 10);
    assert.equal(summary.sampledRuns, 2);
    assert.equal(summary.truncated, true);
    assert.equal(summary.succeeded, 1);
    assert.equal(summary.failed, 1);
    assert.equal(summary.running, 0);
    assert.equal(summary.lastRun?.runId, "run-2");
    assert.equal(summary.lastRun?.status, "completed");
    assert.ok(Math.abs(summary.totalCostUsd - 0.01) < 1e-9);
    assert.ok(summary.avgCostUsd !== null && Math.abs(summary.avgCostUsd - 0.005) < 1e-9);
    assert.deepEqual(summary.recentRuns.map((r) => r.runId), ["run-2", "run-1"]);

    assert.equal(formatUsd(null), "—");
    assert.equal(formatUsd(0), "$0.00");
    assert.equal(formatUsd(0.0042), "$0.0042");
    assert.equal(formatUsd(1.25), "$1.25");
    assert.equal(formatDuration(420), "420ms");
    assert.equal(formatDuration(1800), "1.8s");
    assert.equal(formatDuration(125_000), "2m 5s");
    assert.equal(formatRelativeTime(null), "Never");
    assert.equal(formatRelativeTime(1000, 30_000), "just now");
    assert.equal(formatRelativeTime(0, 5 * 60_000), "5m ago");
  });

  it("a node's text: description (or summary) and docs (or body), blank as none", () => {
    assert.deepEqual(textOf({ summary: "Short", body: "# Long" }), { description: "Short", docs: "# Long" });
    assert.deepEqual(textOf({ description: " ", docs: "" }), { description: null, docs: null });
    assert.deepEqual(textOf(undefined), { description: null, docs: null });
  });

  it("groups and deduplicates ontology edge types and matches node types and edge types for sidebar search", () => {
    const types = [
      { type: "Concept", description: "A core idea", count: 12 },
      { type: "SoftwareComponent", description: "A system piece", count: 8 },
      { type: "CallNote", description: "Notes from a call", count: 3 },
      { type: "Call", description: "A recorded meeting", count: 5 },
      { type: "Person", description: "Someone on a call", count: 4 },
    ];
    // Exact match ranks first, then prefix, then substring, then description-only.
    assert.deepEqual(matchNodeTypes(types, "call").map((t) => t.type), ["Call", "CallNote", "Person"]);
    // Plural and spaced CamelCase forms match too.
    assert.deepEqual(matchNodeTypes(types, "people").map((t) => t.type), ["Person"]);
    assert.deepEqual(matchNodeTypes(types, "software component").map((t) => t.type), ["SoftwareComponent"]);
    assert.deepEqual(matchNodeTypes(types, "  "), []);

    const edgeTypes = groupEdgeTypes([
      { edge_type: "PARENT_OF", source_type: "Concept", target_type: "Concept" },
      { edge_type: "PARENT_OF", source_type: "Concept", target_type: "Concept" },
      { edge_type: "CALLS", source_type: "SoftwareComponent", target_type: "SoftwareComponent" },
      { edge_type: "CALLED_BY", source_type: "Person", target_type: "Call" },
      { edge_type: "HAS_CALL", source_type: "Initiative", target_type: "Call" },
    ]);
    assert.deepEqual(edgeTypes.map((e) => e.edge_type), ["CALLED_BY", "CALLS", "HAS_CALL", "PARENT_OF"]);
    assert.equal(edgeTypes.find((e) => e.edge_type === "PARENT_OF")!.triples.length, 1);

    // Prefix matches rank before substring matches; space-separated form matches underscored names.
    assert.deepEqual(matchEdgeTypes(edgeTypes, "call").map((e) => e.edge_type), ["CALLED_BY", "CALLS", "HAS_CALL"]);
    assert.deepEqual(matchEdgeTypes(edgeTypes, "parent of").map((e) => e.edge_type), ["PARENT_OF"]);
    assert.deepEqual(matchEdgeTypes(edgeTypes, ""), []);

    // Inline type:<NodeType> parsing extracts known singular/plural types and leaves unknown tokens intact.
    assert.deepEqual(parseSearchQuery("type:Concept workflow", types), { keyword: "workflow", type: "Concept" });
    assert.deepEqual(parseSearchQuery("meeting type:people notes", types), { keyword: "meeting notes", type: "Person" });
    assert.deepEqual(parseSearchQuery("type:Concept", types), { keyword: "", type: "Concept" });
    assert.deepEqual(parseSearchQuery("type:Unknown foo", types), { keyword: "type:Unknown foo", type: null });
    assert.deepEqual(parseSearchQuery("  call  ", types), { keyword: "call", type: null });
  });
});

describe("strut/knowledge: unfiltered raw ontology and graph layout", () => {
  const samplePayload = {
    domains: ["entity", "strut"],
    node_types: {
      entity: [
        {
          type: "Person",
          description: "A human",
          attributes: { name: "string", email: "?string" },
          inherited_attributes: {},
          raw: {
            type: "Person",
            domain: "entity",
            ref_id: "schema-person",
            key_spec: "name",
            index: ["name", "email"],
            attributes: { name: "string", email: "?string" },
            inherited_attributes: {},
          },
        },
        {
          type: "Engineer",
          description: "A person who writes code",
          attributes: { language: "?string" },
          inherited_attributes: { name: "string", email: "?string" },
          raw: {
            type: "Engineer",
            domain: "entity",
            parent: "Person",
            ref_id: "schema-eng",
            attributes: { language: "?string" },
            inherited_attributes: { name: "string", email: "?string" },
          },
        },
      ],
      strut: [
        {
          type: "StrutRun",
          description: "One run",
          untyped_search: false,
          attributes: { run_id: "string" },
          inherited_attributes: { name: "string" },
          raw: {
            type: "StrutRun",
            domain: "strut",
            untyped_search: false,
            attributes: { run_id: "string" },
            inherited_attributes: { name: "string" },
          },
        },
      ],
      ungrouped: [
        {
          type: "LegacyType",
          is_deleted: true,
          attributes: {},
          inherited_attributes: {},
          raw: { type: "LegacyType", is_deleted: true, attributes: {}, inherited_attributes: {} },
        },
      ],
    },
    edges: [
      { edge_type: "CHILD_OF", source_type: "Engineer", target_type: "Person" },
      { edge_type: "MENTORS", source_type: "Person", target_type: "Engineer" },
      { edge_type: "REVIEWS", source_type: "Person", target_type: "Engineer" },
      { edge_type: "ABOUT", source_type: "*", target_type: "Person" },
    ],
  };

  it("preserves system types, empty types, deleted schemas, raw properties, and all edges unfiltered", () => {
    const data = buildRawOntology(samplePayload, new Map([["Person", 5]]));
    assert.deepEqual(data.domains, ["entity", "strut", "ungrouped"]);
    assert.deepEqual(data.schemas.map((s) => s.type), ["Engineer", "LegacyType", "Person", "StrutRun"]);
    const eng = data.schemas.find((s) => s.type === "Engineer")!;
    assert.equal(eng.parent, "Person");
    assert.equal(eng.count, 0);
    assert.equal(eng.system, false);
    const run = data.schemas.find((s) => s.type === "StrutRun")!;
    assert.equal(run.system, true);
    assert.equal(run.untypedSearch, false);
    const legacy = data.schemas.find((s) => s.type === "LegacyType")!;
    assert.equal(legacy.deleted, true);

    const core = rawCoreProperties(data.schemas.find((s) => s.type === "Person")!);
    assert.ok(core.some(([k, v]) => k === "key_spec" && v === "name"));
    assert.ok(core.some(([k, v]) => k === "ref_id" && v === "schema-person"));
    assert.ok(!core.some(([k]) => k === "attributes" || k === "inherited_attributes"));
    assert.equal(formatRawValue(["name", "email"]), "name, email");

    const rels = edgesForSchema("Person", data.edges);
    assert.equal(rels.outgoing.length, 2);
    assert.equal(rels.incoming.length, 1);
    assert.equal(rels.wildcard.length, 1);
  });

  it("filters by query and domain while keeping empty filters completely unfiltered", () => {
    const data = buildRawOntology(samplePayload);
    assert.equal(filterRawSchemas(data.schemas).length, 4);
    assert.deepEqual(filterRawSchemas(data.schemas, { domain: "strut" }).map((s) => s.type), ["StrutRun"]);
    assert.deepEqual(filterRawSchemas(data.schemas, { query: "language" }).map((s) => s.type), ["Engineer"]);
  });

  it("lays out domain bands without overlap, flows left-to-right from highest level to lowest level, and groups parallel edges", () => {
    const data = buildRawOntology(samplePayload, new Map([["Person", 5]]));
    const graph = layoutOntologyGraph(data.schemas, data.edges, {
      includeInheritance: true,
      includeRelationships: true,
      includeWildcards: false,
    });
    assert.equal(graph.bands.length, 3);
    assert.equal(graph.nodes.length, 4);
    // Person (parent, depth 0) sits left of Engineer (child, depth 1) in entity band.
    const personNode = graph.nodes.find((n) => n.id === "Person")!;
    const engNode = graph.nodes.find((n) => n.id === "Engineer")!;
    assert.equal(personNode.depth, 0);
    assert.equal(engNode.depth, 1);
    assert.ok(personNode.x + personNode.width < engNode.x, "parent sits to the left of child");
    // No two domain bands overlap.
    for (let i = 0; i < graph.bands.length; i++) {
      for (let j = i + 1; j < graph.bands.length; j++) {
        const a = graph.bands[i]!;
        const b = graph.bands[j]!;
        const overlapX = a.x < b.x + b.width && b.x < a.x + a.width;
        const overlapY = a.y < b.y + b.height && b.y < a.y + a.height;
        assert.equal(overlapX && overlapY, false, `bands ${a.domain} and ${b.domain} must not overlap`);
      }
    }
    // MENTORS and REVIEWS between Person -> Engineer are grouped into one edge; CHILD_OF stays separate.
    const relEdge = graph.edges.find((e) => !e.inheritance && e.source === "Person" && e.target === "Engineer")!;
    assert.deepEqual(relEdge.edgeTypes, ["MENTORS", "REVIEWS"]);
    assert.equal(relEdge.label, "MENTORS · REVIEWS");
    assert.ok(graph.edges.some((e) => e.inheritance && e.source === "Engineer" && e.target === "Person"));
    // Wildcard edge excluded when includeWildcards is false, included with '*' node to the right when true.
    assert.ok(!graph.nodes.some((n) => n.wildcard));
    const withWild = layoutOntologyGraph(data.schemas, data.edges, { includeWildcards: true });
    const wildNode = withWild.nodes.find((n) => n.wildcard && n.id === "*")!;
    assert.ok(wildNode);
    assert.ok(wildNode.x > engNode.x, "wildcard node sits to the right of schema columns");
    assert.ok(withWild.edges.some((e) => e.source === "*" && e.target === "Person"));
  });

  it("places Thing on the far left and progresses deeper subtypes across domains to the far right", () => {
    const hierarchyPayload = {
      domains: ["entity", "strut"],
      node_types: {
        ungrouped: [
          {
            type: "Thing",
            description: "The root type",
            attributes: { name: "string" },
            inherited_attributes: {},
            raw: { type: "Thing", attributes: { name: "string" }, inherited_attributes: {} },
          },
        ],
        entity: [
          {
            type: "Person",
            attributes: {},
            inherited_attributes: { name: "string" },
            raw: { type: "Person", domain: "entity", parent: "Thing" },
          },
          {
            type: "Engineer",
            attributes: {},
            inherited_attributes: { name: "string" },
            raw: { type: "Engineer", domain: "entity", parent: "Person" },
          },
          {
            type: "StaffEngineer",
            attributes: {},
            inherited_attributes: { name: "string" },
            raw: { type: "StaffEngineer", domain: "entity", parent: "Engineer" },
          },
        ],
        strut: [
          {
            type: "StrutRun",
            attributes: {},
            inherited_attributes: { name: "string" },
            raw: { type: "StrutRun", domain: "strut", parent: "Thing" },
          },
        ],
      },
      edges: [
        { edge_type: "CHILD_OF", source_type: "Person", target_type: "Thing" },
        { edge_type: "CHILD_OF", source_type: "StrutRun", target_type: "Thing" },
        { edge_type: "CHILD_OF", source_type: "Engineer", target_type: "Person" },
        { edge_type: "CHILD_OF", source_type: "StaffEngineer", target_type: "Engineer" },
      ],
    };

    const data = buildRawOntology(hierarchyPayload);
    const graph = layoutOntologyGraph(data.schemas, data.edges);
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    const thing = byId.get("Thing")!;
    const person = byId.get("Person")!;
    const run = byId.get("StrutRun")!;
    const eng = byId.get("Engineer")!;
    const staff = byId.get("StaffEngineer")!;

    assert.equal(thing.depth, 0);
    assert.equal(person.depth, 1);
    assert.equal(run.depth, 1);
    assert.equal(eng.depth, 2);
    assert.equal(staff.depth, 3);

    assert.ok(thing.x + thing.width < person.x, "Thing sits on the far left of direct children");
    assert.equal(person.x, run.x, "same-depth types across domains align in the same column");
    assert.ok(person.x + person.width < eng.x, "depth 1 sits left of depth 2");
    assert.ok(eng.x + eng.width < staff.x, "depth 2 sits left of depth 3 (far right)");

    // No two bands overlap.
    for (let i = 0; i < graph.bands.length; i++) {
      for (let j = i + 1; j < graph.bands.length; j++) {
        const a = graph.bands[i]!;
        const b = graph.bands[j]!;
        const overlapX = a.x < b.x + b.width && b.x < a.x + a.width;
        const overlapY = a.y < b.y + b.height && b.y < a.y + a.height;
        assert.equal(overlapX && overlapY, false, `bands ${a.domain} and ${b.domain} must not overlap`);
      }
    }
  });

  it("synthesizes a missing Thing root on the far left and flows child layers rightward along directed relationships", () => {
    const flatPayload = {
      domains: ["strut"],
      node_types: {
        strut: [
          { type: "StrutApp", attributes: {}, inherited_attributes: {}, raw: { type: "StrutApp", domain: "strut", parent: "Thing" } },
          { type: "StrutAppVersion", attributes: {}, inherited_attributes: {}, raw: { type: "StrutAppVersion", domain: "strut", parent: "Thing" } },
          { type: "StrutWorkflow", attributes: {}, inherited_attributes: {}, raw: { type: "StrutWorkflow", domain: "strut", parent: "Thing" } },
          { type: "StrutWorkflowVersion", attributes: {}, inherited_attributes: {}, raw: { type: "StrutWorkflowVersion", domain: "strut", parent: "Thing" } },
        ],
      },
      edges: [
        { edge_type: "ACTIVE_VERSION", source_type: "StrutApp", target_type: "StrutAppVersion" },
        { edge_type: "VERSION_OF", source_type: "StrutAppVersion", target_type: "StrutApp" },
        { edge_type: "USES_WORKFLOW", source_type: "StrutAppVersion", target_type: "StrutWorkflow" },
        { edge_type: "ACTIVE_VERSION", source_type: "StrutWorkflow", target_type: "StrutWorkflowVersion" },
        { edge_type: "VERSION_OF", source_type: "StrutWorkflowVersion", target_type: "StrutWorkflow" },
      ],
    };

    const data = buildRawOntology(flatPayload);
    const graph = layoutOntologyGraph(data.schemas, data.edges);
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    assert.ok(byId.has("Thing"), "Thing root is synthesized when referenced by parent");
    assert.equal(byId.get("Thing")!.depth, 0);
    assert.ok(byId.get("Thing")!.x + byId.get("Thing")!.width < byId.get("StrutApp")!.x, "Thing sits on the far left of its children");
    assert.ok(graph.edges.some((e) => e.inheritance && e.source === "StrutApp" && e.target === "Thing"), "CHILD_OF link connects StrutApp to Thing");
    assert.ok(byId.get("StrutApp")!.x < byId.get("StrutAppVersion")!.x, "StrutApp sits left of StrutAppVersion");
    assert.ok(byId.get("StrutAppVersion")!.x < byId.get("StrutWorkflow")!.x, "StrutAppVersion sits left of StrutWorkflow");
    assert.ok(byId.get("StrutWorkflow")!.x < byId.get("StrutWorkflowVersion")!.x, "StrutWorkflow sits left of StrutWorkflowVersion");
  });
});

describe("strut/knowledge: editable attributes and CRUD payloads", () => {
  const conceptSchema = {
    type: "Concept",
    description: "A concept page",
    attributes: {
      name: "string",
      description: "?string",
      docs: "?string",
      id: "?string",
      unique_source_id: "?string",
      repo: "?string",
      alt_names: "?list",
    },
  };
  const repoSchema = {
    type: "Repository",
    description: "A git repository",
    attributes: {
      url: "string",
      name: "string",
      description: "?string",
      branch: "?string",
      stars: "?int",
      private: "?boolean",
    },
  };

  it("excludes system attributes and IDs from editing, while keeping required IDs on create", () => {
    for (const k of ["ref_id", "key", "node_key", "created_at", "updated_at", "unique_source_id", "text_embeddings", "entity_ref_id", "is_owner"]) {
      assert.equal(isSystemAttribute(k, { mode: "edit" }), true, k);
      assert.equal(isSystemAttribute(k, { mode: "create", required: true }), true, k);
    }
    assert.equal(isSystemAttribute("id", { mode: "edit", required: true }), true, "id is never editable");
    assert.equal(isSystemAttribute("id", { mode: "create", required: false }), true, "optional id excluded on create");
    assert.equal(isSystemAttribute("id", { mode: "create", required: true }), false, "required id allowed on create");
    assert.equal(isSystemAttribute("description", { mode: "edit" }), false);
    assert.equal(isSystemAttribute("url", { mode: "edit" }), false);
  });

  it("orders editable fields primary-first, then required, then populated, then optional; displays non-system attributes", () => {
    const fields = editableFields(conceptSchema, { name: "Apps", repo: "stakwork/strut" }, "edit");
    assert.deepEqual(fields.map((f) => f.name), ["name", "description", "docs", "repo", "alt_names"]);
    assert.equal(fields.find((f) => f.name === "docs")?.multiline, "long");
    assert.equal(fields.find((f) => f.name === "description")?.multiline, "short");

    const shown = displayAttributes({
      ref_id: "r1",
      id: "sys-1",
      name: "Apps",
      description: "Desc",
      docs: "# Docs",
      repo: "stakwork/strut",
      alt_names: ["A", "B"],
      created_at: 1700000000,
    }, conceptSchema);
    assert.deepEqual(shown, [
      { name: "alt_names", value: "A, B" },
      { name: "repo", value: "stakwork/strut" },
    ]);
    assert.equal(attrLabel("alt_names"), "Alt names");

    // Concept metadata extraction and formatting.
    assert.deepEqual(
      conceptMeta({ created_by: "ada-7f3c", created_at: 1_700_000_000_000, updated_at: 1_700_000_100_000, properties: {} }),
      { createdBy: "ada-7f3c", createdAt: 1_700_000_000_000, updatedAt: 1_700_000_100_000 },
    );
    assert.deepEqual(
      conceptMeta({ properties: { created_by: "  tom  ", created_at: 1_700_000_000_000 } }),
      { createdBy: "tom", createdAt: 1_700_000_000_000 },
    );
    assert.deepEqual(conceptMeta({ created_by: "  ", created_at: 0, updated_at: -1, properties: {} }), {});
    const sameYear = formatConceptTime(Date.UTC(2026, 5, 10, 14, 30), Date.UTC(2026, 11, 1));
    assert.ok(sameYear.length > 0 && !sameYear.includes("2026"), `omits current year: ${sameYear}`);
    const priorYear = formatConceptTime(Date.UTC(2025, 5, 10, 14, 30), Date.UTC(2026, 11, 1));
    assert.ok(priorYear.includes("2025"), `includes prior year: ${priorYear}`);

    // When get-ontology flattens `description: "?string"` onto the schema's `description` field,
    // editableFields still surfaces `description` (and edit mode surfaces existing non-system props).
    const flatFields = editableFields({ attributes: { url: "string", name: "string" }, rawDescription: "?string" } as never, {}, "create");
    assert.deepEqual(flatFields.map((f) => f.name), ["name", "description", "url"]);
  });

  it("parses typed values and validates create payloads", () => {
    assert.deepEqual(parseAttrValue("42", "int"), { value: 42 });
    assert.ok("error" in parseAttrValue("3.5", "int"));
    assert.deepEqual(parseAttrValue("true", "boolean"), { value: true });
    assert.deepEqual(parseAttrValue("foo, bar\nbaz", "list"), { value: ["foo", "bar", "baz"] });
    assert.equal(formatAttrValue(["a", "b"], "list"), "a, b");

    const fields = editableFields(repoSchema, {}, "create");
    const missing = buildCreateData(fields, { name: "strut" });
    assert.ok("error" in missing && /url is required/.test(missing.error));

    const built = buildCreateData(fields, { url: "https://github.com/stakwork/strut", name: "strut", description: "Workflow engine", stars: "10", private: "false" });
    assert.deepEqual(built, {
      node_data: { url: "https://github.com/stakwork/strut", name: "strut", description: "Workflow engine", stars: 10, private: false },
    });
  });

  it("builds minimal edit payloads: uses edits for existing Concept docs, properties_to_be_deleted when cleared", () => {
    const fields = editableFields(conceptSchema, { name: "Apps", description: "Old", docs: "# Old docs", repo: "stakwork/strut" }, "edit");
    const current = { name: "Apps", description: "Old", docs: "# Old docs", repo: "stakwork/strut" };
    const draft = initialDraft(fields, current);
    assert.deepEqual(buildEditPayload("Concept", fields, current, draft), { payload: {}, changed: false });

    const edited = buildEditPayload("Concept", fields, current, { ...draft, description: "New", docs: "# New docs", repo: "" });
    assert.deepEqual(edited, {
      changed: true,
      payload: {
        node_data: { description: "New" },
        edits: [{ property: "docs", old: "# Old docs", new: "# New docs" }],
        properties_to_be_deleted: ["repo"],
      },
    });

    // When Concept has no docs yet, node_data.docs is used.
    const emptyDocs = buildEditPayload("Concept", fields, { name: "Apps" }, { ...initialDraft(fields, { name: "Apps" }), docs: "# First" });
    assert.deepEqual(emptyDocs, { changed: true, payload: { node_data: { docs: "# First" } } });
  });
});

describe("strut/knowledge: Artifact Design Style content helpers", () => {
  it("parses JSON objects and arrays from both JS values and JSON strings, ignoring scalars and invalid JSON", () => {
    assert.deepEqual(parseJsonValue({ a: 1 }), { ok: true, data: { a: 1 } });
    assert.deepEqual(parseJsonValue([1, 2]), { ok: true, data: [1, 2] });
    assert.deepEqual(parseJsonValue('{"pod": 3000, "admin": 3001}'), { ok: true, data: { pod: 3000, admin: 3001 } });
    assert.deepEqual(parseJsonValue('  ["a", "b"]  '), { ok: true, data: ["a", "b"] });
    assert.deepEqual(parseJsonValue("plain text"), { ok: false });
    assert.deepEqual(parseJsonValue("{not json}"), { ok: false });
    assert.deepEqual(parseJsonValue(42), { ok: false });
    assert.deepEqual(parseJsonValue(null), { ok: false });
  });

  it("detects Markdown structure without triggering on plain scalar strings", () => {
    assert.equal(looksLikeMarkdown("## Heading\n\nBody"), true);
    assert.equal(looksLikeMarkdown("- item one\n- item two"), true);
    assert.equal(looksLikeMarkdown("Use `pod up` to start."), true);
    assert.equal(looksLikeMarkdown("```yaml\nclaim: test\n```"), true);
    assert.equal(looksLikeMarkdown("First paragraph.\n\nSecond paragraph."), true);
    assert.equal(looksLikeMarkdown("plain_snake_case"), false);
    assert.equal(looksLikeMarkdown("https://github.com/stakwork/strut"), false);
    assert.equal(looksLikeMarkdown("active"), false);
  });

  it("classifies rich attributes and detects uniform object arrays for tables", () => {
    assert.equal(isRichAttribute({ status: "ok" }), "json");
    assert.equal(isRichAttribute('{"a": 1}'), "json");
    assert.equal(isRichAttribute("## Notes\n- one"), "markdown");
    assert.equal(isRichAttribute("simple value"), null);
    assert.deepEqual(
      uniformTableColumns([
        { name: "Alice", role: "admin" },
        { name: "Bob", role: "member", active: true },
      ]),
      ["name", "role", "active"],
    );
    assert.equal(uniformTableColumns([{ name: "Only one" }]), null);
    assert.equal(uniformTableColumns([{ a: { nested: 1 } }, { a: { nested: 2 } }]), null);
    assert.equal(isHttpUrl("https://github.com/stakwork/strut"), true);
    assert.equal(isHttpUrl("not a url"), false);
  });
});

describe("strut/knowledge: the changes view's moments", () => {
  it("reads now, a time ago, a date and a commit as history/read takes them; anything else as none", () => {
    const now = Date.UTC(2026, 10, 9, 12, 0, 0);
    assert.equal(momentOf("now", now), "main");
    assert.equal(momentOf(" Now ", now), "main");
    assert.equal(momentOf("1 day ago", now), "2026-11-08T12:00:00.000Z");
    assert.equal(momentOf("3 hours ago", now), "2026-11-09T09:00:00.000Z");
    assert.equal(momentOf("2 weeks ago", now), "2026-10-26T12:00:00.000Z");
    assert.equal(momentOf("2026-11-01", now), "2026-11-01T00:00:00.000Z");
    assert.equal(momentOf("a1b2c3d4e5f6", now), "a1b2c3d4e5f6");
    assert.equal(momentOf("", now), null);
    assert.equal(momentOf("yesterday-ish", now), null);
    // A Concept branch's name, when the history holds it (plans/concept-evals.md item c).
    assert.equal(momentOf("try", now, ["main", "try"]), "try");
    assert.equal(momentOf(" Try ", now, ["main", "try"]), "try");
    assert.equal(momentOf("try", now), null);
    assert.equal(momentOf("main", now, ["main", "try"]), "main");
  });
});

describe("strut/knowledge: claims and the changes waiting on a person", () => {
  const claim = (id: string, status: PageClaim["status"]): PageClaim => ({ id, text: id, status });
  const change = (id: string, step: string, input: unknown, createdAt = "2026-11-11T10:00:00Z", status = "pending"): PendingChange => ({ id, step, title: id, status, createdAt, input });

  it("a claim's latest evidence in a line: what a person said and who, or what a check saw; the worst status first", () => {
    assert.equal(evidenceLine({ content: "too long", mode: "asserted", by: "evan" }), "evan said: “too long”");
    assert.equal(evidenceLine({ content: "too long", mode: "asserted", by: "person" }), "A person said: “too long”");
    assert.equal(evidenceLine({ content: "three lines", mode: "observed" }), "Checked: three lines");
    assert.equal(evidenceLine({ content: "  ", mode: "observed" }), null);
    assert.equal(evidenceLine(undefined), null);
    assert.deepEqual([claim("a", "supported"), claim("b", "unknown"), claim("c", "refuted"), claim("d", "stale")].sort(byStatus).map((c) => c.id), ["c", "d", "b", "a"]);
  });

  it("why the claims are not shown, in one line, from the step's refusal", () => {
    assert.equal(
      claimsUnavailable('knowledge/page: this caller may not read "private", where the Concept tree is kept (an app\'s page reads only what an app may)'),
      "Claims aren't shown here: this app may not read where the tree is kept.",
    );
    assert.equal(claimsUnavailable("knowledge/page needs the claims layer (ctx.services.knowledge): a strut server on a graph, with claims on"), "This server keeps no claims.");
    assert.equal(claimsUnavailable("boom"), "Couldn't read the claims: boom");
  });

  it("the Concept a change is to: an edit, move or delete its node; a new page under another the parent; anything else none", () => {
    assert.equal(conceptOfChange(change("e", "graph/edit-node", { ref_id: "a", node_data: { docs: "x" } })), "a");
    assert.equal(conceptOfChange(change("m", "graph/move-node", { ref_id: "a", to_ref_id: "b" })), "a");
    assert.equal(conceptOfChange(change("d", "graph/delete-node", { ref_id: "a" })), "a");
    const triplet = { source_ref_id: "p", edge_type: "PARENT_OF", target_type: "Concept", target_data: { name: "New" } };
    assert.equal(conceptOfChange(change("t", "graph/create-triplet", triplet)), "p");
    assert.equal(conceptOfChange(change("t", "graph/create-triplet", { ...triplet, edge_type: "RELATES_TO" })), null);
    assert.equal(conceptOfChange(change("t", "graph/create-triplet", { ...triplet, target_type: "Person" })), null);
    assert.equal(conceptOfChange(change("x", "graph/create-node", { node_type: "Concept", node_data: { name: "x" } })), null);
    assert.equal(conceptOfChange(change("x", "graph/edit-node", {})), null);
    // The dream's own two read the same way.
    assert.equal(conceptOfChange(change("e", "knowledge/edit-page", { ref_id: "a", node_data: { docs: "x" } })), "a");
    assert.equal(conceptOfChange(change("t", "knowledge/add-page", triplet)), "p");
    assert.equal(conceptOfChange(change("t", "knowledge/add-page", { ...triplet, target_type: "Person" })), null);
  });

  it("the changes by Concept, oldest first, only what still waits and only Concepts in the tree; what waits across the tree, changes first", () => {
    const tree = buildTree([c("a", "Alpha"), c("b", "Beta"), c("z", "Zeta")], [edge("a", "b")]);
    const list = [
      change("late", "graph/edit-node", { ref_id: "a" }, "2026-11-11T12:00:00Z"),
      change("early", "graph/edit-node", { ref_id: "a" }, "2026-11-11T09:00:00Z"),
      change("again", "graph/edit-node", { ref_id: "b" }, "2026-11-11T09:30:00Z", "failed"),
      change("done", "graph/edit-node", { ref_id: "b" }, "2026-11-11T09:00:00Z", "applied"),
      change("gone", "graph/edit-node", { ref_id: "elsewhere" }),
    ];
    const by = changesByConcept(list, tree);
    assert.deepEqual([...by].map(([id, l]) => [id, l.map((p) => p.id)]), [["a", ["early", "late"]], ["b", ["again"]]]);
    assert.deepEqual([...changesByConcept(list).keys()].sort(), ["a", "b", "elsewhere"], "no tree: every Concept named");

    const claimed = [
      { concept: "Zeta", ref_id: "z", claims: [claim("1", "refuted"), claim("2", "refuted"), claim("3", "supported")] },
      { concept: "Beta", ref_id: "b", claims: [claim("4", "refuted")] },
      { concept: "Gone", ref_id: "elsewhere", claims: [claim("5", "refuted")] },
      { concept: "Alpha", ref_id: "a", claims: [claim("6", "stale")] },
    ];
    const waiting = waitingAcross(tree, by, claimed);
    assert.deepEqual(waiting.map((w) => [w.name, w.changes, w.refuted]), [["Alpha", 2, 0], ["Beta", 1, 1], ["Zeta", 0, 2]]);
    assert.deepEqual(waiting.map(waitingWords), ["2 changes", "1 change · 1 refuted", "2 refuted"]);
    assert.deepEqual(waitingAcross(tree, new Map(), []), []);
  });
});

describe("strut/knowledge: a Concept's checks and the tests of its page", () => {
  const s = (supports: boolean, run = "1"): Sample => ({ run, supports });
  const pass = (n: number) => Array.from({ length: n }, (_, i) => s(true, `p${i}`));
  const fail = (n: number) => Array.from({ length: n }, (_, i) => s(false, `f${i}`));

  it("a row draws its newest ten dots and counts the earlier ones; a tally in words", () => {
    assert.equal(DOTS_MAX, 10);
    assert.deepEqual(capped(pass(4)), { more: 0, shown: pass(4) });
    const many = [...fail(6), ...pass(10)];
    assert.deepEqual(capped(many), { more: 6, shown: pass(10) }, "the earlier six are a count");
    assert.deepEqual(tally(many), { passed: 10, judged: 16 });
    assert.equal(tallyWords(many), "10 of 16 passed");
    assert.equal(tallyWords([]), "Not run yet");
    // What the count is on: the concept, and the ones under it when it has some (its verdicts count by them too).
    assert.equal(countedOn({}), "on the concept");
    assert.equal(countedOn({ byTree: true }), "on the concept and those under it");
  });

  it("beside the verdicts, what their runs took and cost on average: each run once, however many checks judged it", () => {
    const ran = (run: string, ms: number, cost: number, supports = true): Sample => ({ run, supports, ms, cost, trial: true });
    // Two checks judged the same two runs: the runs count once.
    const side = [ran("a", 600_000, 0.5), ran("b", 1_200_000, 0.7), ran("a", 600_000, 0.5, false), ran("b", 1_200_000, 0.7)];
    assert.deepEqual(spendOf(side), { runs: 2, ms: 900_000, cost: 0.6 });
    assert.equal(spendWords(side), "15 min · $0.60 a run");
    assert.equal(spendWords([ran("a", 850_601, 0.6409914)]), "14 min · $0.64", "one run is not an average");
    assert.equal(spendOf([s(true)]), null, "a person's own work says nothing");
    assert.equal(spendWords([]), "");
    assert.deepEqual([durationWords(45_000), durationWords(59_400), durationWords(3_900_000), durationWords(7_200_000)], ["45 s", "59 s", "1 h 5 min", "2 h"]);
    assert.deepEqual([costWords(0), costWords(0.003), costWords(0.656)], ["$0", "under $0.01", "$0.66"]);
  });

  it("which wording did better is the share that passed on each; none while a side has no verdict", () => {
    assert.equal(outcomeOf(pass(16), fail(16)), "page");
    assert.equal(outcomeOf([...pass(14), ...fail(2)], pass(16)), "change");
    assert.equal(outcomeOf(pass(4), pass(8)), "same", "a share, not a count");
    assert.equal(outcomeOf(pass(4), []), "none");
    assert.equal(outcomeOf([], fail(4)), "none");
    assert.equal(allSamples({ samples: { a: pass(2), b: fail(1) } }).length, 3, "every check's verdicts on a wording");
  });

  it("a test is drawn as its piece going in, whichever side the page is; a rewording in the order it was tried", () => {
    const side = (docs: string) => ({ version: docs, docs, samples: {} });
    const full = "Talk here.\nYou are ONE assistant who works.\nAnswer from what is known.";
    const without = "Talk here.\nAnswer from what is known.";
    // A piece of the page taken out to test it (every seeded page's tests): the piece reads as added, the page second.
    const seeded = drawnOf({ page: side(full), change: side(without), tried: "change" });
    assert.deepEqual(seeded, { piece: true, order: ["change", "page"], labels: ["Without it", "With it"] });
    assert.deepEqual(verdictOf(seeded, "page"), { words: "It helps", good: true });
    assert.equal(useLabel(seeded, "page"), null, "the page did better: nothing to use");
    assert.deepEqual(verdictOf(seeded, "change"), { words: "It hurts", good: false });
    assert.equal(useLabel(seeded, "change"), "Take it out");
    // A piece tried on the page: the same card, the page first.
    const added = drawnOf({ page: side(without), change: side(full), tried: "change" });
    assert.deepEqual(added, { piece: true, order: ["page", "change"], labels: ["Without it", "With it"] });
    assert.deepEqual(verdictOf(added, "change"), { words: "It helps", good: true });
    assert.equal(useLabel(added, "change"), "Put it in");
    // Once used, the same test reads from the page's new wording: the diff and the rows stay, the page's badge moves.
    const used = drawnOf({ page: side(full), change: side(without), tried: "page" });
    assert.deepEqual(used.order, ["change", "page"]);
    assert.deepEqual(verdictOf(used, "same"), { words: "No difference" });
    assert.equal(verdictOf(used, "none"), null);
    // A rewording: before, then after, in the order it was tried.
    const reworded = "Talk here.\nYou are one assistant.\nAnswer from what is known.";
    const tried = drawnOf({ page: side(full), change: side(reworded), tried: "change" });
    assert.deepEqual(tried, { piece: false, order: ["page", "change"], labels: ["Before", "After"] });
    assert.deepEqual(verdictOf(tried, "change"), { words: "After is better", good: true });
    assert.equal(useLabel(tried, "change"), "Use it");
    assert.deepEqual(drawnOf({ page: side(reworded), change: side(full), tried: "page" }).order, ["change", "page"], "used: the page is after");
    assert.deepEqual(verdictOf(drawnOf({ page: side(reworded), change: side(full), tried: "page" }), "change"), { words: "Before is better", good: false });
    assert.deepEqual(drawnOf({ page: side(full), change: side(reworded) }).order, ["page", "change"], "a server that does not say: the page first");
  });

  it("a case in a line, and a message as a new case shaped like the check's own", () => {
    const ask = { workflow: "orchestrator", input: { prompt: "Can you use bash?" } };
    assert.equal(caseLabel(ask), "Can you use bash?");
    assert.equal(caseLabel({ input: { a: 1, b: "x" } }), '{"a":1,"b":"x"}');
    assert.equal(workflowFor({ cases: [ask] }), "orchestrator");
    assert.equal(workflowFor({ cases: [] }, [{ cases: [] }, { cases: [ask] }]), "orchestrator", "another check's on the page");
    assert.equal(workflowFor({ cases: [] }), undefined);
    assert.deepEqual(caseFor({ cases: [ask] }, "  Can you read a PDF? ", "orchestrator"), { workflow: "orchestrator", input: { prompt: "Can you read a PDF?" } });
    assert.deepEqual(caseFor({ cases: [{ workflow: "ask", input: { question: "q" } }] }, "Why?", "ask"), { workflow: "ask", input: { question: "Why?" } }, "the field the check's cases use");
    assert.deepEqual(caseFor({ cases: [] }, "Hi", "greeter"), { workflow: "greeter", input: { prompt: "Hi" } });
    assert.equal(caseFor({ cases: [] }, "Hi", undefined), null);
    assert.equal(caseFor({ cases: [ask] }, " ", "orchestrator"), null);
    assert.deepEqual(caseFor({ cases: [ask] }, "Hi", "orchestrator", "Orchestrator"), { workflow: "orchestrator", input: { prompt: "Hi" } }, "only a job's case takes a kind");
  });

  it("a job's case keeps the kind its page's cases run as, and the first runs as the page's own, so the job opens the page", () => {
    const ask = { workflow: "orchestrator", input: { prompt: "Can you use bash?" } };
    const hive = { workflow: "job", input: { kind: "Pod Setup", prompt: "Set up the workspace hive" } };
    assert.equal(caseLabel(hive), "Set up the workspace hive", "a job's case reads as its prompt");
    // The first case of a page's check: a job of the page's own kind.
    assert.deepEqual(caseFor({ cases: [] }, "Set up the workspace shop", "job", "Pod Setup"), { workflow: "job", input: { kind: "Pod Setup", prompt: "Set up the workspace shop" } });
    // Beside one: its kind, here another page's (a claim on Plan tested by Code Change jobs).
    const change = { workflow: "job", input: { kind: "Code Change", prompt: "Fix the login" } };
    assert.deepEqual(caseFor({ cases: [change] }, "Add a page", "job", "Plan"), { workflow: "job", input: { kind: "Code Change", prompt: "Add a page" } });
    // A check with none takes another check's on the page.
    assert.deepEqual(caseFor({ cases: [] }, "Set up shop", "job", "Pod Setup", [{ cases: [ask] }, { cases: [hive] }]), { workflow: "job", input: { kind: "Pod Setup", prompt: "Set up shop" } });
    // No page to name: no kind.
    assert.deepEqual(caseFor({ cases: [] }, "Hi", "job"), { workflow: "job", input: { prompt: "Hi" } });
  });

  it("who wrote a check; a sample's message and reply; what is running; the samples asked for", () => {
    assert.deepEqual(["strut", "ai", "person", undefined, "evan"].map(speakerLabel), ["Seeded", "Learned", "Added here", "Added here", "By evan"]);
    assert.equal(messageOf({ prompt: "Can you use bash?" }), "Can you use bash?");
    assert.equal(messageOf({ prompt: "x", session: "s" }), '{"prompt":"x","session":"s"}');
    assert.equal(replyOf({ output: { text: "Yes.", artifacts: [] } }), "Yes.");
    assert.equal(replyOf({ output: "plain" }), "plain");
    assert.equal(replyOf({ error: "boom" }), "The run failed: boom");
    // The question is the output's `ask`, shown apart from the reply's text.
    assert.equal(askOf({ output: { text: "One question first.", ask: { message: "Where does your website live?" } } }), "Where does your website live?");
    assert.equal(askOf({ output: { text: "Yes." } }), null);
    assert.equal(askOf({ output: { text: "Yes.", ask: { message: " " } } }), null);
    assert.equal(askOf({ error: "boom" }), null);
    assert.equal(unopenedWords(1), "1 run never opened the concept");
    assert.equal(unopenedWords(4), "4 runs never opened the concept");
    // A check's count is its cases' own: a case of another check's is not.
    assert.equal(unopenedOf({ cases: [{ id: "a", workflow: "w", input: {} }, { id: "b", workflow: "w", input: {} }, { workflow: "w", input: {} }] }, { unopened: { a: 2, b: 1, c: 4 } }), 3);
    assert.equal(unopenedOf({ cases: [{ id: "a", workflow: "w", input: {} }] }, {}), 0);
    // The job a trial's reply would have started (the orchestrator's `held`), drawn under the reply.
    assert.equal(heldOf({ output: { text: "Yes." } }), null);
    assert.equal(heldOf({ output: { text: "On it.", held: { title: "x" } } }), null, "no brief, no job");
    assert.equal(heldOf({ error: "boom" }), null);
    assert.deepEqual(heldOf({ output: { text: "On it.", held: { brief: "Do the thing.", title: "The thing", kind: "Research", repos: ["https://github.com/a/b"], peer: "" } } }), {
      title: "The thing",
      brief: "Do the thing.",
      rest: ["kind: Research", "repos: https://github.com/a/b"],
    });
    assert.equal(runningWords([]), null);
    assert.equal(runningWords([{ total: 8, done: 3 }, { total: 8, done: 2 }]), "Running: 5 of 16 judged");
    assert.deepEqual(["4", "20", "0", "21", "2.5", "x", ""].map(samplesOf), [4, 20, null, null, null, null, null]);
  });
});

describe("strut/knowledge: what the dream learned, cycle by cycle", () => {
  const lesson = (concept: string, change?: string) => ({ session: "c-1", turn: 1, said: "too long", concept, claim: "Summaries are short", ...(change ? { change } : {}) });
  const cycle = (run: string, over: Partial<DreamCycle> = {}): DreamCycle => ({
    run, status: "success", startedAt: "2026-11-13T04:00:00Z", finishedAt: "2026-11-13T04:01:00Z", tree: "Personal", review: false, turns: 3, lessons: [], stuck: [], ...over,
  });

  it("the cycles about one Concept: a lesson's claim is on it, or its run changed the page; newest first as read", () => {
    const list = [cycle("3", { lessons: [lesson("Personal", "a Summaries page")] }), cycle("2"), cycle("1", { lessons: [lesson("Writing")] })];
    assert.deepEqual(cyclesFor(list, "Personal").map((c) => c.run), ["3"]);
    // The page the change made names no lesson, but its history carries the run that made it.
    const changed = runsOf([{ runs: ["3"] }, { runs: [] }, { runs: ["2", "9"] }]);
    assert.deepEqual([...changed].sort(), ["2", "3", "9"]);
    assert.deepEqual(cyclesFor(list, "Summaries", changed).map((c) => c.run), ["3", "2"]);
    assert.deepEqual(cyclesFor(list, "Nowhere"), []);
  });

  it("what a cycle changed, as two moments: from the commit before its first to its last; none when no commit carries its run", () => {
    const commits = [{ id: "c3", time: "2026-11-13T04:00:09Z" }, { id: "c2", time: "2026-11-13T04:00:03Z" }];
    assert.deepEqual(cycleSpan(commits, { id: "c1" }), { from: "c1", to: "c3" });
    assert.deepEqual(cycleSpan(commits, null), { from: "2026-11-13T04:00:02.000Z", to: "c3" }, "the history's first: a second before");
    assert.equal(cycleSpan([], { id: "c1" }), null);
  });

  it("a cycle in a line; why the cycles are not shown, from the step's refusal (nothing for a member)", () => {
    assert.equal(cycleWords(cycle("1", { lessons: [lesson("A"), lesson("B")], turns: 14 })), "2 lessons · 14 turns read");
    assert.equal(cycleWords(cycle("1", { turns: 1, more: true })), "nothing learned · 1 turn read, more waiting");
    assert.equal(cycleWords(cycle("1", { status: "error", turns: 0 })), "it did not finish");
    // What it read of the graph, beside the turns or alone.
    assert.equal(cycleWords(cycle("1", { lessons: [lesson("A")], turns: 2, changes: 3 })), "1 lesson · 2 turns and 3 records read");
    assert.equal(cycleWords(cycle("1", { turns: 0, changes: 1 })), "nothing learned · 1 record read");
    assert.equal(cyclesUnavailable("knowledge/cycles is an admin's: only strut's own page, shown to an admin of this server, reads what the dream learned"), null);
    assert.equal(
      cyclesUnavailable('knowledge/cycles: this caller may not read "private", where the Concept tree is kept'),
      "What the dream learned isn't shown here: this app may not read where the tree is kept.",
    );
    assert.equal(cyclesUnavailable("knowledge/cycles needs the claims layer (ctx.services.knowledge)"), "This server keeps no claims, so there is no dream.");
    assert.equal(cyclesUnavailable("boom"), "Couldn't read what the dream learned: boom");
  });

  it("each Concept's parents by name, for the diff to climb to its root", () => {
    const tree = buildTree([c("a", "Alpha"), c("b", "Beta"), c("x", "Hive"), c("z", "Zeta")], [edge("a", "b"), edge("x", "b")]);
    const of = parentsByName(tree);
    assert.deepEqual([of("Beta"), of("Alpha"), of("Nope")], [["Hive", "Alpha"].sort((p, q) => p.localeCompare(q)), [], undefined]);
    assert.equal(parentsByName(undefined)("Beta"), undefined);
  });
});

describe("strut/knowledge: admin Cypher query console helpers", () => {
  it("parses optional JSON params: empty -> undefined, object -> params, invalid or non-object -> error", () => {
    assert.deepEqual(parseQueryParams(""), { ok: true, params: undefined });
    assert.deepEqual(parseQueryParams("   \n\t "), { ok: true, params: undefined });
    assert.deepEqual(parseQueryParams('{"name": "Job", "limit": 5}'), { ok: true, params: { name: "Job", limit: 5 } });

    const arr = parseQueryParams("[1, 2, 3]");
    assert.equal(arr.ok, false);
    assert.match(arr.error, /JSON object/i);

    const prim = parseQueryParams('"hello"');
    assert.equal(prim.ok, false);
    assert.match(prim.error, /JSON object/i);

    const bad = parseQueryParams("{bad");
    assert.equal(bad.ok, false);
    assert.match(bad.error, /Invalid JSON params/i);
  });

  it("classifies read-only violations, admin refusals, timeouts, and general errors clearly", () => {
    const ro = classifyQueryError('knowledge/query: read-only Cypher: "CREATE" is not allowed. Write through the graph/* steps instead.');
    assert.equal(ro.kind, "read-only");
    assert.equal(ro.title, "Read-only query blocked");
    assert.match(ro.detail, /CREATE/);

    const roNeo4j = classifyQueryError("Writing in read access mode not allowed");
    assert.equal(roNeo4j.kind, "read-only");

    const adm = classifyQueryError("knowledge/query is an admin's: only strut's own page, shown to an admin of this server, runs read-only Cypher queries");
    assert.equal(adm.kind, "admin");
    assert.equal(adm.title, "Admin access required");

    const to = classifyQueryError("Query timed out after 15000ms");
    assert.equal(to.kind, "timeout");
    assert.equal(to.title, "Query timed out");

    const gen = classifyQueryError("knowledge/query: Parser exception: Invalid input");
    assert.equal(gen.kind, "error");
    assert.equal(gen.title, "Query failed");
    assert.equal(gen.detail, "Parser exception: Invalid input");
  });

  it("formats elapsed timing, row summaries, row-limit presets, and Cmd/Ctrl+Enter shortcut", () => {
    assert.equal(QUERY_STEP, "knowledge/query");
    assert.equal(DEFAULT_ROW_LIMIT, 100);
    assert.ok(ROW_LIMIT_OPTIONS.includes(100));
    assert.equal(formatElapsed(0.4), "< 1 ms");
    assert.equal(formatElapsed(12.6), "13 ms");
    assert.equal(formatElapsed(1420), "1.42 s");
    assert.equal(formatRowSummary({ rowCount: 1, truncated: false, elapsedMs: 5 }), "1 row in 5 ms");
    assert.equal(formatRowSummary({ rowCount: 100, truncated: true, elapsedMs: 42 }), "100 rows (truncated) in 42 ms");
    assert.equal(isRunShortcut({ key: "Enter", metaKey: true }), true);
    assert.equal(isRunShortcut({ key: "Enter", ctrlKey: true }), true);
    assert.equal(isRunShortcut({ key: "Enter" }), false);
    assert.equal(isRunShortcut({ key: "a", metaKey: true }), false);
  });
});

describe("knowledge/lib/experiments — a trial's samples with no verdict", () => {
  it("of a stopped one, lists those its runs lost, not the ones the stop left unrun", () => {
    const left = [
      { arm: "main", case: "c1", state: "lost" as const, workflow: "w", run: "r1", why: "the run was cancelled" },
      { arm: "main", case: "c1", state: "unrun" as const, why: "a person stopped it" },
      { arm: "main", case: "c2", state: "unrun" as const, why: "its case is no longer kept" },
    ];
    const view = { stopped: "a person stopped it", failed: [], left } as unknown as TrialView;
    assert.deepEqual(leftRows(view).map((r) => [r.case, r.words, r.sample?.run]), [["c1", "the run was cancelled", "r1"], ["c2", "its case is no longer kept", undefined]]);
  });
});

describe("strut/knowledge — seeded at boot beside strut/views", () => {
  let kit: KitLocation;
  const dirs: string[] = [];
  const tmp = async (p: string) => {
    const d = await mkdtemp(join(tmpdir(), p));
    dirs.push(d);
    return d;
  };
  const quiet = { serveUi: false, enableChat: false, scheduler: false } as const;
  before(async () => {
    kit = await kitForTests();
  });
  after(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });

  it("publishes strut/knowledge with strut/views compiled in, lists it in GET /apps as Knowledge; a reboot is a no-op; `knowledge: false` and `views: false` seed none", async () => {
    const dataDir = await tmp("strut-knowledge-seed-");
    const first = await createStrut({ ...quiet, workspace: new FileWorkspaceStore(dataDir), store: new MemoryRunStore(), kit });
    const app = await first.apps.get(KNOWLEDGE_APP);
    assert.ok(app, "seeded");
    assert.deepEqual([app.version, app.publisher, app.versions[app.version]?.source, app.stale], ["v1", "strut", "seed", false]);
    assert.equal(app.hash, await treeHash(KNOWLEDGE_DIR));
    assert.equal(app.manifest.title, "Knowledge");
    assert.deepEqual(app.manifest.grants.workflows, []);
    assert.deepEqual(app.manifest.grants.steps, [
      "graph/count", "graph/create-node", "graph/delete-node", "graph/edit-node",
      "graph/find", "graph/get-ontology", "graph/graph-edges", "graph/graph-get-batched", "graph/graph-neighbors", "graph/graph-search", "history/read",
      // The learning loop: the Concepts that carry claims; a Concept's checks and the tests of its page, which an
      // admin runs, adds to and uses; what the dream learned (an admin's), and its changes a person decides here.
      "knowledge/claims",
      "knowledge/checks", "knowledge/add-check", "knowledge/cases", "knowledge/trial", "knowledge/trials", "knowledge/test", "knowledge/use", "knowledge/sample",
      "knowledge/cycles", "knowledge/query", "knowledge/schema-impact", "knowledge/delete-schema", "proposal/list", "proposal/get", "proposal/decide",
    ]);
    const info = JSON.parse(await readFile(join(app.dir, "dist", "build.json"), "utf8"));
    const views = (await first.apps.get(VIEWS_APP))!;
    assert.deepEqual(info.imports, [{ name: VIEWS_APP, version: views.version, hash: views.hash }], "strut/views compiled in");
    assert.deepEqual(info.warnings, []);
    const html = await readFile(join(app.dir, "dist", "index.html"), "utf8");
    assert.match(html, /Reading the graph/);
    assert.doesNotMatch(html, /SPRINT-AF/, "the views gallery's fixtures stay out");
    assert.match(html, /flowchart-v2/, "Mermaid, for a page's ```mermaid block (MermaidDiagrams)");
    // Mermaid's tiny build is 2.85 MB of it; the app itself about 1.1 MB.
    assert.ok(info.bytes < 4_500_000, `${info.bytes} bytes`);

    // What a host's sidebar reads (stadeum's launcher: every app but strut/views, by title).
    const listed = (await (await first.app.request("/apps")).json()) as { apps: Array<{ name: string; title: string; activeVersion: string; publisher?: string }> };
    const row = listed.apps.find((a) => a.name === KNOWLEDGE_APP);
    assert.deepEqual(row && [row.title, row.activeVersion, row.publisher], ["Knowledge", "v1", "strut"]);

    const again = await createStrut({ ...quiet, workspace: new FileWorkspaceStore(dataDir), store: new MemoryRunStore(), kit });
    assert.deepEqual(Object.keys((await again.apps.get(KNOWLEDGE_APP))!.versions), ["v1"], "no second version");
    assert.deepEqual(await seedKnowledgeApp({ workspace: again.workspace, kit }), { version: "v1", changed: false });

    const off = await createStrut({ ...quiet, workspace: new FileWorkspaceStore(await tmp("strut-knowledge-off-")), store: new MemoryRunStore(), kit, knowledge: false });
    assert.equal(await off.apps.get(KNOWLEDGE_APP), null);
    assert.ok(await off.apps.get(VIEWS_APP), "the others still seeded");
    const noViews = await createStrut({ ...quiet, workspace: new FileWorkspaceStore(await tmp("strut-knowledge-noviews-")), store: new MemoryRunStore(), kit, views: false });
    assert.equal(await noViews.apps.get(KNOWLEDGE_APP), null, "nothing to build it against");
  });

  it("STRUT_HOST_CONFIG may turn it off, and nothing else", async () => {
    const file = join(await tmp("strut-knowledge-host-"), "host.json");
    await writeFile(file, JSON.stringify({ knowledge: false }));
    assert.deepEqual(hostConfigFromEnv({ STRUT_HOST_CONFIG: file }), { knowledge: false });
    await writeFile(file, JSON.stringify({ knowledge: true }));
    assert.throws(() => hostConfigFromEnv({ STRUT_HOST_CONFIG: file }), /"knowledge" must be false/);
  });
});

// The page's calls on a real graph, through the app door, as its viewer.
const ladybug = testBackends().find((t) => t.kind === "ladybug")!;
describe("strut/knowledge — its page reads the tree on a graph", { skip: ladybug.skip }, () => {
  let b: GraphBackend;
  let root = "";
  let strut: Strut;
  let registry: StepRegistry;
  const store = new MemoryRunStore();
  /** The page's `step_run` as `actor`; `admin` when the door holds full scope (an admin's session, the key). */
  const page = (actor = "alice", admin = false) => {
    const tools = buildAppTools({ apps: strut.apps, registry, services: strut.services, actor, admin, runStepDeps: { store, workspace: strut.workspace } });
    const app = appIdentity(KNOWLEDGE_APP, "v1");
    return async (type: string, config: Record<string, unknown> = {}) =>
      (await (tools[STEP_RUN_TOOL] as any).execute({ type, config, app }, { toolCallId: "t", messages: [] })) as { error?: string; result?: any };
  };
  before(async () => {
    b = await ladybug.open();
    await ladybug.wipe(b);
    root = await mkdtemp(join(tmpdir(), "strut-knowledge-graph-"));
    registry = await createRegistry([]);
    strut = await createStrut({
      workspace: new WorkspaceManager(join(root, "ws")),
      graph: b,
      store,
      registry,
      kit: await kitForTests(),
      serveUi: false,
      enableChat: false,
      scheduler: false,
      builder: false,
      concepts: false,
      autoResume: false,
    });
  });
  after(async () => {
    await strut?.close?.().catch(() => {});
    await ladybug.close(b);
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it("pages the Concepts, reads PARENT_OF among them and builds the tree; the ontology, counts, searches and neighbours pass; a member's graph write is refused, an admin's lands", async () => {
    const write = async (name: string, docs?: string) => (await b.nodes.write({ type: "Concept", data: { name, description: `About ${name}`, ...(docs ? { docs } : {}) } })).ref_id;
    const cb = await write("Codebase", "# Codebase\n\nEvery repository the team builds.");
    const st = await write("strut");
    const ap = await write("Apps");
    const lo = await write("Loose");
    await b.edges.write({ edge: "PARENT_OF", source_ref_id: cb, target_ref_id: st });
    await b.edges.write({ edge: "PARENT_OF", source_ref_id: st, target_ref_id: ap });

    const call = page();
    const found = await call("graph/find", { node_type: "Concept", orderBy: "name", limit: 2 });
    assert.equal(found.error, undefined, found.error);
    assert.equal(found.result.nodes.length, 2);
    assert.ok(found.result.cursor, "a second page");
    const rest = await call("graph/find", { node_type: "Concept", orderBy: "name", limit: 2, cursor: found.result.cursor });
    const nodes = [...found.result.nodes, ...rest.result.nodes];
    assert.deepEqual(nodes.map((n: any) => conceptOf(n).name).sort(), ["Apps", "Codebase", "Loose", "strut"]);
    assert.equal(conceptOf(nodes.find((n: any) => n.ref_id === cb)).docs, "# Codebase\n\nEvery repository the team builds.");

    // Field projection: omitting `docs` returns lightweight Concept rows for the tree.
    const slim = await call("graph/find", { node_type: "Concept", orderBy: "name", limit: 10, fields: ["name", "description"] });
    assert.equal(slim.error, undefined, slim.error);
    assert.equal(slim.result.nodes.length, 4);
    const slimCb = slim.result.nodes.find((n: any) => n.ref_id === cb);
    assert.equal(slimCb.name, "Codebase");
    assert.equal(slimCb.properties.docs, undefined, "projected query omits docs");
    const badField = await call("graph/find", { node_type: "Concept", fields: ["no_such_field"] });
    assert.match(String(badField.result ?? badField.error), /has no field "no_such_field"/);

    // Single-call node counts (`graph/count`) replace per-type `graph/find` storms in readOntology.
    const counts = await call("graph/count", {});
    assert.equal(counts.error, undefined, counts.error);
    assert.equal(counts.result.nodes.by_type.Concept, 4);

    const ids = nodes.map((n: any) => n.ref_id);
    const edges = await call("graph/graph-edges", { ref_ids: ids, among: ids });
    assert.equal(edges.error, undefined, edges.error);
    const tree = buildTree(nodes.map(conceptOf), edges.result.edges);
    assert.deepEqual(tree.roots, [cb]);
    assert.deepEqual(tree.unplaced, [lo]);
    assert.deepEqual(pathToRoot(tree, ap), [cb, st, ap]);

    // The ontology the sidebar and Types pulldown list: all built-in types included, even when empty.
    const onto = await call("graph/get-ontology", {});
    assert.equal(onto.error, undefined, onto.error);
    const ontoTypes = Object.values(onto.result.node_types as Record<string, Array<{ type: string; description?: string }>>).flat();
    const countedTypes = await Promise.all(
      ontoTypes.map(async (t) => {
        const r = await call("graph/find", { node_type: t.type, limit: 1, count: true });
        return { type: t.type, description: typeDescription(t.description), count: r.error ? 0 : (r.result.total ?? 0) };
      }),
    );
    const ordered = orderTypes(countedTypes);
    assert.equal(ordered[0]?.type, "Concept");
    for (const builtin of ["Concept", "Person", "Claim", "Check", "Evidence", "TestCase", "StrutWorkflow", "StrutRun", "StrutJob", "StrutApp", "StrutProposal"]) {
      assert.ok(ordered.some((t) => t.type === builtin), `built-in type ${builtin} should be listed in sidebar and Types pulldown`);
    }
    const rawOnto = await call("graph/get-ontology", { include_edges: true, include_attributes: true, include_raw: true });
    assert.equal(rawOnto.error, undefined, rawOnto.error);
    const builtRaw = buildRawOntology(rawOnto.result);
    assert.ok(builtRaw.schemas.some((s) => s.type === "Concept" && s.raw["type"] === "Concept"));
    assert.ok(builtRaw.schemas.some((s) => s.system && s.type.startsWith("Strut")));
    assert.ok(Array.isArray(builtRaw.edges));
    const counted = await call("graph/find", { node_type: "Concept", limit: 1, count: true });
    assert.equal(counted.result.total, 4);

    for (const [type, config] of [
      ["graph/graph-get-batched", { ref_ids: [ap] }],
      ["graph/graph-search", { q: "Apps" }],
      ["graph/graph-neighbors", { ref_id: st }],
      ["graph/graph-search", { q: "Apps", type: "Concept" }],
    ] as const) assert.equal((await call(type, config)).error, undefined, type);
    // The graph view's call: a concept's PARENT_OF neighbours, both ways.
    const around = await call("graph/graph-neighbors", { ref_id: st, edge_type: ["PARENT_OF"] });
    assert.deepEqual(around.result.map((n: any) => `${n.direction}:${n.name}`).sort(), ["forward:Apps", "reverse:Codebase"]);
    // The card's links: every edge, grouped and read from this node.
    const all = await call("graph/graph-neighbors", { ref_id: st });
    assert.deepEqual(groupLinks(all.result).map((g) => g.label).sort(), ["Children", "Parents"]);

    // A member's page writes nothing: not a Concept, not a domain node (it declares no graph types).
    await createNodeSchema(b, b.schemas, {
      type: "Repository",
      attributes: { url: "string", name: "string", description: "?string" },
      key_spec: "url",
      index: ["name", "description"],
    });
    for (const [type, config] of [
      ["graph/edit-node", { ref_id: ap, node_data: { docs: "x" } }],
      ["graph/delete-node", { ref_id: ap }],
      ["graph/create-node", { node_type: "Concept", node_data: { name: "New" } }],
      ["graph/create-node", { node_type: "Repository", node_data: { url: "https://example.com/r", name: "r" } }],
      ["graph/create-triplet", { source_ref_id: lo, edge_type: "PARENT_OF", target_ref_id: ap }],
    ] as const) assert.match((await call(type, config)).error!, /not granted|refused/i, `a member's page: ${type}`);
    assert.equal((await b.reader.getNode(ap))?.properties["docs"], undefined, "a member's edit did not land");

    // An admin's page creates, edits and deletes any domain node, Concept included.
    const admin = page("ada", true);
    const createdRepo = await admin("graph/create-node", {
      node_type: "Repository",
      node_data: { url: "https://github.com/stakwork/strut", name: "strut", description: "Initial" },
    });
    assert.equal(createdRepo.error, undefined, createdRepo.error);
    assert.ok(createdRepo.result.ref_id);
    // A member may not touch the node an admin made either.
    assert.match((await call("graph/edit-node", { ref_id: createdRepo.result.ref_id, node_data: { description: "Mine" } })).error!, /refused/i);
    assert.match((await call("graph/delete-node", { ref_id: createdRepo.result.ref_id })).error!, /refused/i);

    const editedRepo = await admin("graph/edit-node", {
      ref_id: createdRepo.result.ref_id,
      node_data: { description: "Workflow engine" },
    });
    assert.equal(editedRepo.error, undefined, editedRepo.error);
    assert.equal((await b.reader.getNode(createdRepo.result.ref_id))?.properties["description"], "Workflow engine");

    const createdConcept = await admin("graph/create-node", {
      node_type: "Concept",
      node_data: { name: "TempNote", description: "Draft", docs: "# Draft" },
    });
    assert.equal(createdConcept.error, undefined, createdConcept.error);
    const beforeEdit = (await admin("graph/graph-get-batched", { ref_ids: [createdConcept.result.ref_id] })).result.nodes[0];
    assert.equal(beforeEdit.created_by, "ada", "Concept records who added it");
    assert.equal(typeof beforeEdit.created_at, "number");
    assert.ok(beforeEdit.created_at > 0);
    assert.equal(beforeEdit.updated_at, beforeEdit.created_at);
    await new Promise((r) => setTimeout(r, 10));
    const editedConcept = await admin("graph/edit-node", {
      ref_id: createdConcept.result.ref_id,
      node_data: { description: "Updated" },
      edits: [{ property: "docs", old: "# Draft", new: "# Updated" }],
    });
    assert.equal(editedConcept.error, undefined, editedConcept.error);
    const updatedConcept = await b.reader.getNode(createdConcept.result.ref_id);
    assert.equal(updatedConcept?.properties["description"], "Updated");
    assert.equal(updatedConcept?.properties["docs"], "# Updated");
    assert.equal(updatedConcept?.created_by, "ada", "edit preserves who added it");
    assert.equal(updatedConcept?.created_at, beforeEdit.created_at, "edit preserves when it was added");
    assert.ok(typeof updatedConcept?.updated_at === "number" && updatedConcept.updated_at >= beforeEdit.updated_at, "edit updates last-edited timestamp");
    const afterEdit = (await admin("graph/graph-get-batched", { ref_ids: [createdConcept.result.ref_id] })).result.nodes[0];
    assert.equal(afterEdit.created_by, "ada");
    assert.equal(afterEdit.created_at, beforeEdit.created_at);
    assert.equal(afterEdit.updated_at, updatedConcept?.updated_at);

    const deletedConcept = await admin("graph/delete-node", { ref_id: createdConcept.result.ref_id });
    assert.equal(deletedConcept.error, undefined, deletedConcept.error);
    assert.equal(await b.reader.getNode(createdConcept.result.ref_id), null);

    const deletedRepo = await admin("graph/delete-node", { ref_id: createdRepo.result.ref_id });
    assert.equal(deletedRepo.error, undefined, deletedRepo.error);
    assert.equal(await b.reader.getNode(createdRepo.result.ref_id), null);

    // Strut's own types, the ontology's roots and the claims layer stay refused, even to an admin's page.
    for (const [type, config] of [
      ["graph/create-node", { node_type: "StrutRun", node_data: { name: "x" } }],
      ["graph/create-node", { node_type: "Claim", node_data: { id: "c1", claim_text: "x" } }],
      ["graph/create-node", { node_type: "Thing", node_data: { name: "x" } }],
      ["graph/create-triplet", { source_ref_id: lo, edge_type: "PARENT_OF", target_ref_id: ap }],
    ] as const) assert.match((await admin(type, config)).error!, /not granted|refused/i, `refused: ${type}`);
    assert.match((await call("run/list", { workflow: "job" })).error!, /grant/i);

    // A non-signed-in caller (no actor, not admin) cannot write through strut/knowledge.
    const anonTools = buildAppTools({ apps: strut.apps, registry, services: strut.services, runStepDeps: { store, workspace: strut.workspace } });
    const anonRes = (await (anonTools[STEP_RUN_TOOL] as any).execute(
      { type: "graph/create-node", config: { node_type: "Concept", node_data: { name: "Anon" } }, app: appIdentity(KNOWLEDGE_APP, "v1") },
      { toolCallId: "t-anon", messages: [] },
    )) as { error?: string };
    assert.match(anonRes.error!, /refused/i, "unauthenticated write refused");

    // Admin-only read-only Cypher query through the Knowledge app door:
    // non-admin member is refused; admin runs read-only queries with params & maxRows; write clauses are blocked.
    const memberQuery = await call("knowledge/query", { cypher: "MATCH (n:Node {node_type: 'Concept'}) RETURN n.name AS name" });
    assert.match(memberQuery.error!, /is an admin's/i, "member cannot run knowledge/query");

    const adminQuery = await admin("knowledge/query", {
      cypher: "MATCH (n:Node {node_type: 'Concept'}) WHERE n.deleted_at IS NULL AND n.name <> $skip RETURN n.name AS name ORDER BY name",
      params: { skip: "Loose" },
      maxRows: 2,
    });
    assert.equal(adminQuery.error, undefined, adminQuery.error);
    assert.deepEqual(adminQuery.result.columns, ["name"]);
    assert.equal(adminQuery.result.rowCount, 2);
    assert.equal(adminQuery.result.truncated, true);
    assert.equal(typeof adminQuery.result.elapsedMs, "number");

    const writeQuery = await admin("knowledge/query", { cypher: "CREATE (n:Concept {name: 'Evil'}) RETURN n" });
    assert.match(writeQuery.error!, /read-only Cypher/i, "write clause blocked");
  });

  it("links Lingo terms and their dictation Mishearing records in both directions while keeping Mishearing out of search", async () => {
    const call = page();
    const hemburg = (await b.nodes.write({ type: "Lingo", data: { name: "Hemburg", alt_names: ["Hemburgers"] } })).ref_id;
    const hamburg = (await b.nodes.write({ type: "Mishearing", data: { entity_ref_id: hemburg, value: "Hamburg", form: "Hemburg" } })).ref_id;

    // From the Lingo term: Mishearing appears as a reverse MISHEARING_OF neighbor and groups under "Mishearings".
    const termNeighbors = await call("graph/graph-neighbors", { ref_id: hemburg });
    assert.equal(termNeighbors.error, undefined, termNeighbors.error);
    assert.deepEqual(
      termNeighbors.result.map((n: any) => ({ ref_id: n.ref_id, node_type: n.node_type, name: n.name, edge_type: n.edge_type, direction: n.direction })),
      [{ ref_id: hamburg, node_type: "Mishearing", name: "Hamburg", edge_type: "MISHEARING_OF", direction: "reverse" }],
    );
    assert.deepEqual(
      groupLinks(termNeighbors.result).map((g) => [g.label, g.nodes.map((n) => n.name)]),
      [["Mishearings", ["Hamburg"]]],
    );

    // Resolving both nodes via graph-get-batched returns the Lingo's incoming mishearing count and the Mishearing's details.
    const batched = await call("graph/graph-get-batched", { ref_ids: [hemburg, hamburg] });
    assert.equal(batched.error, undefined, batched.error);
    const byId = new Map<string, any>(batched.result.nodes.map((n: any) => [n.ref_id, n]));
    assert.equal(byId.get(hemburg)?.edges?.["<-MISHEARING_OF"], 1);
    assert.equal(byId.get(hamburg)?.node_type, "Mishearing");
    assert.equal(byId.get(hamburg)?.name, "Hamburg");
    assert.equal(byId.get(hamburg)?.properties?.value, "Hamburg");
    assert.equal(byId.get(hamburg)?.properties?.form, "Hemburg");
    assert.equal(byId.get(hamburg)?.edges?.["MISHEARING_OF"], 1);

    // From the Mishearing node: the Lingo term appears as a forward MISHEARING_OF neighbor and groups under "Mishearing of".
    const mishearingNeighbors = await call("graph/graph-neighbors", { ref_id: hamburg });
    assert.equal(mishearingNeighbors.error, undefined, mishearingNeighbors.error);
    assert.deepEqual(
      mishearingNeighbors.result.map((n: any) => ({ ref_id: n.ref_id, node_type: n.node_type, name: n.name, edge_type: n.edge_type, direction: n.direction })),
      [{ ref_id: hemburg, node_type: "Lingo", name: "Hemburg", edge_type: "MISHEARING_OF", direction: "forward" }],
    );
    assert.deepEqual(
      groupLinks(mishearingNeighbors.result).map((g) => [g.label, g.nodes.map((n) => n.name)]),
      [["Mishearing of", ["Hemburg"]]],
    );

    // Mishearing stays hidden from general graph search and find.
    const search = await call("graph/graph-search", { q: "Hamburg" });
    assert.equal(search.error, undefined, search.error);
    assert.ok(!search.result.some((n: any) => n.node_type === "Mishearing"));
    const findMishearing = await call("graph/find", { node_type: "Mishearing" });
    assert.match(findMishearing.error ?? JSON.stringify(findMishearing.result), /unknown node type/i);
  });

  it("reads a Concept's history and the tree between two moments through history/read (plans/concept-history.md §8 item 4)", async () => {
    const call = page();
    // The page's own client: each read through the app door, as the kit's would.
    const client = { run: async (type: string, config: Record<string, unknown> = {}) => {
      const r = await call(type, config);
      if (r.error) throw new Error(r.error);
      return r.result;
    } } as never;
    // The test wrote its Concepts past any run: a sync records them.
    const synced = await call("history/read", { action: "sync" });
    assert.equal(synced.error, undefined, synced.error);
    if (synced.result?.history === false) return; // no git here: nothing to read
    const first = (await readLog(client, { path: "concepts", limit: 5 })).commits[0]!;
    const apps = (await b.reader.namesLike("Concept", "Apps", 1))[0]!;
    await b.nodes.update(apps.ref_id, { set: { description: "The apps strut ships." } });
    await call("history/read", { action: "sync" });

    const history = (await readLog(client, { path: "concepts/concept-apps.md" })).commits;
    assert.ok(history.length >= 2, "the edit is a commit of its own");
    assert.equal((await readPage(client, "concepts/concept-apps.md", first.id))!.attributes["description"], "About Apps");
    // Only the commits carrying a run: a run that changed nothing here has none.
    assert.deepEqual((await readLog(client, { path: "concepts", run: "1700000000000" })).commits, []);
    const d = foldConceptDiff((await readDiff(client, { from: first.id, to: "main" })).entries);
    assert.deepEqual(d.pages.map((p) => `${p.name}:${p.status}`), ["Apps:edited"]);
    assert.deepEqual(d.pages[0]!.attributes, [{ name: "description", before: "About Apps", after: "The apps strut ships." }]);
    assert.deepEqual(d.pages[0]!.after!.parents, ["strut"]);
  });

  it("the dream's changes: an admin's page lists them, draws one over its page and decides it; a member's sees none; claims say why they are not shown", async () => {
    const [apps] = await b.reader.namesLike("Concept", "Apps", 1);
    const [cb] = await b.reader.namesLike("Concept", "Codebase", 1);
    const proposals = (strut.services as unknown as { proposals: { propose: (p: unknown) => Promise<{ id: string }> } }).proposals;
    // As the dream proposes them: a run no person launched, in no conversation.
    const by = { workflow: DREAM, runId: "1", path: "dream/tend" };
    const edit = await proposals.propose({ step: "graph/edit-node", input: { ref_id: apps!.ref_id, node_data: { docs: "Every app strut ships." } }, title: "Edit a node", rationale: "The person asked for it.", by });
    const add = await proposals.propose({
      step: "graph/create-triplet",
      input: { source_ref_id: cb!.ref_id, edge_type: "PARENT_OF", target_type: "Concept", target_data: { name: "Style", description: "How code reads." } },
      title: "Add a page",
      by,
    });
    // Another workflow's, made in a person's conversation: never listed here.
    await proposals.propose({ step: "graph/edit-node", input: { ref_id: apps!.ref_id, node_data: { docs: "x" } }, title: "Hers", by: { workflow: "orchestrator", runId: "2", path: "orchestrator/agent", actor: "alice", session: "alice/c1" } });

    const ada = page("ada", true);
    const listed = await ada("proposal/list", { workflow: DREAM, status: "pending", input: true });
    assert.equal(listed.error, undefined, listed.error);
    assert.equal(listed.result.admin, true, "admin page gets admin: true even when claims layer is off");
    assert.deepEqual(listed.result.proposals.map((p: any) => p.id).sort(), [edit.id, add.id].sort());
    const tree = buildTree((await ada("graph/find", { node_type: "Concept", limit: 50 })).result.nodes.map(conceptOf), []);
    assert.deepEqual([...changesByConcept(listed.result.proposals, tree)].map(([id, l]) => [tree.nodes[id]!.name, l.map((p) => p.title)]).sort(), [["Apps", ["Edit a node"]], ["Codebase", ["Add a page"]]]);
    // A member sees none of them, and may not decide one; a model-written page is never shown them either.
    const mo = page("mo");
    const moListed = await mo("proposal/list", { workflow: DREAM, status: "pending" });
    assert.deepEqual(moListed.result.proposals, []);
    assert.equal(moListed.result.admin, undefined, "member page does not get admin: true");
    assert.match((await mo("proposal/decide", { id: edit.id, action: "accept" })).error!, /not yours to decide/);

    // What the card draws: the change over the page as it is now, through the app's own grants.
    const client = { run: async (type: string, config: Record<string, unknown> = {}) => {
      const r = await ada(type, config);
      if (r.error) throw new Error(r.error);
      return r.result;
    } } as never;
    const added = await readProposalEntry(client, add.id);
    assert.deepEqual(added.entry, { path: "concepts/concept-style.md", after: { name: "Style", attributes: { description: "How code reads." }, parents: ["Codebase"] } });

    // The admin decides: rejected, nothing runs; accepted, the page changes.
    assert.equal((await ada("proposal/decide", { id: add.id, action: "reject" })).result.status, "rejected");
    const accepted = await ada("proposal/decide", { id: edit.id, action: "accept" });
    assert.equal(accepted.result.status, "applied", accepted.error ?? JSON.stringify(accepted.result));
    assert.equal(accepted.result.decision.by, "ada");
    assert.equal((await b.reader.getNode(apps!.ref_id))!.properties["docs"], "Every app strut ships.");
    assert.deepEqual((await ada("proposal/list", { workflow: DREAM, status: "pending" })).result.proposals, []);

    // No claims layer on this server: the card says so in one line.
    const claims = await ada("knowledge/checks", { concept: "Apps" });
    assert.equal(claimsUnavailable(claims.error!), "This server keeps no claims.");
    // Running a check, testing a change and using a wording are an admin's page's alone: a member's is refused
    // before anything is read, an admin's gets as far as the claims layer this server lacks.
    for (const [step, config] of [
      ["knowledge/add-check", { concept: "Apps", text: "x" }],
      ["knowledge/cases", { claim: "c1", cases: [] }],
      ["knowledge/trial", { claim: "c1", n: 1 }],
      ["knowledge/trial", { stop: "t1" }],
      ["knowledge/test", { concept: "Apps", docs: "x", n: 1 }],
      ["knowledge/use", { test: "t1" }],
      ["knowledge/sample", { workflow: "orchestrator", run: "1" }],
    ] as const) {
      assert.match((await mo(step, config)).error!, /is an admin's/, step);
      assert.match((await ada(step, config)).error!, /claims layer/, step);
    }

    // A page's text written in place: an admin's page alone, the docs it had replaced whole, the history keeping it.
    assert.match((await mo("knowledge/use", { ref_id: apps!.ref_id, docs: "Mine." })).error!, /is an admin's/);
    const wrote = await ada("knowledge/use", { ref_id: apps!.ref_id, docs: "Every app strut ships.\n\nAnd the ones it builds.", description: "The apps." });
    assert.equal(wrote.error, undefined, wrote.error);
    assert.equal(wrote.result.status, "Success");
    const now = (await b.reader.getNode(apps!.ref_id))!.properties;
    assert.equal(now["docs"], "Every app strut ships.\n\nAnd the ones it builds.");
    assert.equal(now["description"], "The apps.");
    assert.equal((await ada("knowledge/use", { ref_id: apps!.ref_id, docs: "Every app strut ships.\n\nAnd the ones it builds." })).result.status, "unchanged");

    // Renaming a Concept in place through `knowledge/use`: updates name + key, refuses empty or duplicate names, and refuses non-admins.
    assert.match((await mo("knowledge/use", { ref_id: apps!.ref_id, name: "Hacked" })).error!, /is an admin's/);
    assert.match((await ada("knowledge/use", { ref_id: apps!.ref_id, name: "   " })).error!, /cannot be empty/);
    const renamed = await ada("knowledge/use", { ref_id: apps!.ref_id, name: "Applications" });
    assert.equal(renamed.error, undefined, renamed.error);
    assert.equal(renamed.result.status, "Success");
    const afterRename = await b.reader.getNode(apps!.ref_id);
    assert.equal(afterRename!.name, "Applications");
    assert.equal(afterRename!.properties["name"], "Applications");
    assert.equal((await ada("knowledge/use", { ref_id: apps!.ref_id, name: "Applications" })).result.status, "unchanged");
    // Duplicate name fails without overwriting the Concept.
    const dup = await b.nodes.write({ type: "Concept", data: { name: "Existing Concept" } });
    assert.match((await ada("knowledge/use", { ref_id: apps!.ref_id, name: "Existing Concept" })).error!, /already exists/i);
    assert.equal((await b.reader.getNode(apps!.ref_id))!.name, "Applications");
    assert.equal((await b.reader.getNode(dup.ref_id))!.name, "Existing Concept");
    // Rename back to keep later assertions clean.
    assert.equal((await ada("knowledge/use", { ref_id: apps!.ref_id, name: "Apps" })).result.status, "Success");

    // What the dream learned: granted, and an admin's alone (its lessons quote what people said); a member's page
    // is refused before anything is read, and sees no button. With no claims layer there is no dream to read.
    assert.equal(cyclesUnavailable((await mo(CYCLES_STEP, {})).error!), null);
    assert.equal(cyclesUnavailable((await ada(CYCLES_STEP, {})).error!), "This server keeps no claims, so there is no dream.");

    // Admin-only schema impact, soft-delete, and permanent purge through the Knowledge app door.
    await createNodeSchema(b, b.schemas, { type: "ParentArtifact", attributes: { label: "?string" }, domain: "entity" });
    await createNodeSchema(b, b.schemas, { type: "ChildArtifact", parent: "ParentArtifact", attributes: { code: "?string" }, domain: "entity" });
    const childNode = await b.nodes.write({ type: "ChildArtifact", data: { name: "c-one", code: "A1" } });
    const otherNode = await b.nodes.write({ type: "ParentArtifact", data: { name: "p-one", label: "P1" } });
    await b.schemas.createEdgeSchema("ChildArtifact", "RELATES_TO", "ParentArtifact");
    await b.edges.write({ edge: "RELATES_TO", source_ref_id: childNode.ref_id, target_ref_id: otherNode.ref_id });

    // Non-admin member is refused both schema-impact and delete-schema.
    assert.match((await mo("knowledge/schema-impact", { type: "ChildArtifact" })).error!, /is an admin's/);
    assert.match((await mo("knowledge/delete-schema", { type: "ChildArtifact", mode: "soft" })).error!, /is an admin's/);
    assert.match((await mo("knowledge/delete-schema", { type: "ChildArtifact", mode: "permanent", confirm_permanent: true })).error!, /is an admin's/);

    // Admin sees protected status on Strut system type and is refused deletion.
    const sysImpact = await ada("knowledge/schema-impact", { type: "StrutRun" });
    assert.equal(sysImpact.error, undefined, sysImpact.error);
    assert.equal(sysImpact.result.protected, true);
    assert.equal(sysImpact.result.system, true);
    assert.equal(sysImpact.result.can_soft_delete, false);
    assert.equal(sysImpact.result.can_permanent_delete, false);
    assert.match((await ada("knowledge/delete-schema", { type: "StrutRun", mode: "soft" })).error!, /closed in-code registry/);

    // Admin sees active child schemas blocking ParentArtifact deletion.
    const parentImpact = await ada("knowledge/schema-impact", { type: "ParentArtifact" });
    assert.equal(parentImpact.error, undefined, parentImpact.error);
    assert.deepEqual(parentImpact.result.child_schemas, ["ChildArtifact"]);
    assert.equal(parentImpact.result.can_soft_delete, false);
    assert.match((await ada("knowledge/delete-schema", { type: "ParentArtifact", mode: "soft" })).error!, /active child schemas/);

    // Admin previews and soft-deletes ChildArtifact.
    const childImpact = await ada("knowledge/schema-impact", { type: "ChildArtifact" });
    assert.equal(childImpact.error, undefined, childImpact.error);
    assert.equal(childImpact.result.node_count, 1);
    assert.equal(childImpact.result.edge_count, 1);
    assert.equal(childImpact.result.can_soft_delete, true);

    const softDel = await ada("knowledge/delete-schema", { type: "ChildArtifact", mode: "soft" });
    assert.equal(softDel.error, undefined, softDel.error);
    assert.equal(softDel.result.mode, "soft");
    assert.equal(softDel.result.deleted_nodes, 1);
    assert.equal(softDel.result.already_deleted, false);

    // Permanent purge requires explicit confirm_permanent: true.
    assert.match((await ada("knowledge/delete-schema", { type: "ChildArtifact", mode: "permanent" })).error!, /confirm_permanent/);
    const purged = await ada("knowledge/delete-schema", { type: "ChildArtifact", mode: "permanent", confirm_permanent: true });
    assert.equal(purged.error, undefined, purged.error);
    assert.equal(purged.result.mode, "permanent");
    assert.equal(purged.result.deleted_nodes, 1);
    assert.equal(purged.result.purged_schema, true);
  });

  it("detects admin via proposal/list both with claims enabled and with claims disabled; non-admins stay false", async () => {
    const kit = await kitForTests();
    for (const claims of [false, true]) {
      const subDir = await mkdtemp(join(tmpdir(), `strut-knowledge-admin-${claims ? "on" : "off"}-`));
      const g = await ladybug.open();
      try {
        await ladybug.wipe(g);
        const s = await createStrut({
          workspace: new GraphWorkspaceStore(g, { materializeDir: join(subDir, "steps") }),
          graph: g,
          store: new MemoryRunStore(),
          registry,
          kit,
          claims,
          serveUi: false,
          enableChat: false,
          scheduler: false,
          builder: false,
          concepts: false,
          autoResume: false,
        });
        try {
          const callAs = (actor: string, admin: boolean) => {
            const tools = buildAppTools({ apps: s.apps, registry, services: s.services, actor, admin, runStepDeps: { store: new MemoryRunStore(), workspace: s.workspace } });
            const app = appIdentity(KNOWLEDGE_APP, "v1");
            return async (type: string, config: Record<string, unknown> = {}) =>
              (await (tools[STEP_RUN_TOOL] as any).execute({ type, config, app }, { toolCallId: "t", messages: [] })) as { error?: string; result?: any };
          };
          const adminCall = callAs("ada", true);
          const memberCall = callAs("mo", false);

          const adminProposals = await adminCall("proposal/list", { workflow: DREAM, status: "pending", input: true });
          assert.equal(adminProposals.error, undefined, adminProposals.error);
          assert.equal(adminProposals.result.admin, true, `claims=${claims}: admin gets admin: true`);

          const memberProposals = await memberCall("proposal/list", { workflow: DREAM, status: "pending", input: true });
          assert.equal(memberProposals.error, undefined, memberProposals.error);
          assert.equal(memberProposals.result.admin, undefined, `claims=${claims}: member does not get admin: true`);

          const adminCycles = await adminCall(CYCLES_STEP, { limit: 30 });
          const memberCycles = await memberCall(CYCLES_STEP, { limit: 30 });
          assert.equal(cyclesUnavailable(memberCycles.error!), null, `claims=${claims}: member is refused cycles`);
          if (claims) {
            assert.equal(adminCycles.error, undefined, adminCycles.error);
            assert.deepEqual(adminCycles.result.cycles, []);
          } else {
            assert.equal(cyclesUnavailable(adminCycles.error!), "This server keeps no claims, so there is no dream.");
          }
        } finally {
          await s.close?.().catch(() => {});
        }
      } finally {
        await ladybug.close(g);
        await rm(subDir, { recursive: true, force: true, maxRetries: 5 });
      }
    }
  });
});

describe("strut/knowledge: node type delete guards and confirmation helpers", () => {
  it("flags protected Strut system types, Thing, wildcard, and internal plumbing types", () => {
    for (const t of ["StrutRun", "strutworkflow", "Thing", "*", "Schema", "EdgeText", "Merge"]) {
      const p = uiSchemaProtection(t);
      assert.equal(p.protected, true, t);
      assert.equal(p.system, true, t);
      assert.ok(p.reason, t);
    }
    for (const t of ["Widget", "Person", "Concept"]) {
      const p = uiSchemaProtection(t);
      assert.equal(p.protected, false, t);
      assert.equal(p.reason, null, t);
    }
  });

  it("finds active direct child schemas and ignores soft-deleted children", () => {
    const schemas = [
      { type: "Vehicle", parent: "Thing", deleted: false },
      { type: "ElectricCar", parent: "Vehicle", deleted: false },
      { type: "Bike", parent: "Vehicle", deleted: false },
      { type: "OldCar", parent: "Vehicle", deleted: true },
      { type: "Person", parent: "Thing", deleted: false },
    ];
    assert.deepEqual(activeChildSchemas("Vehicle", schemas), ["Bike", "ElectricCar"]);
    assert.deepEqual(activeChildSchemas("ElectricCar", schemas), []);
  });

  it("computes soft/permanent delete guards with explanations for protected, parent, and already-deleted types", () => {
    const strutGuard = schemaDeleteGuard({ type: "StrutRun" });
    assert.equal(strutGuard.canSoftDelete, false);
    assert.equal(strutGuard.canPermanentDelete, false);
    assert.match(strutGuard.disabledReason ?? "", /Strut system types/);

    const parentGuard = schemaDeleteGuard({ type: "Vehicle", childSchemas: ["ElectricCar"] });
    assert.equal(parentGuard.canSoftDelete, false);
    assert.equal(parentGuard.canPermanentDelete, false);
    assert.match(parentGuard.disabledReason ?? "", /ElectricCar/);

    const softDeletedGuard = schemaDeleteGuard({ type: "Widget", deleted: true });
    assert.equal(softDeletedGuard.canSoftDelete, false);
    assert.equal(softDeletedGuard.canPermanentDelete, true);
    assert.match(softDeletedGuard.softDeleteReason ?? "", /already soft-deleted/);
    assert.equal(softDeletedGuard.permanentDeleteReason, null);

    const normalGuard = schemaDeleteGuard({ type: "Widget" });
    assert.equal(normalGuard.canSoftDelete, true);
    assert.equal(normalGuard.canPermanentDelete, true);
    assert.equal(normalGuard.disabledReason, null);
  });

  it("requires exact type name match to confirm permanent delete, and respects guard for both modes", () => {
    const allowed = schemaDeleteGuard({ type: "Widget" });
    assert.equal(canConfirmSchemaDelete("soft", allowed, "", "Widget"), true);
    assert.equal(canConfirmSchemaDelete("permanent", allowed, "", "Widget"), false);
    assert.equal(canConfirmSchemaDelete("permanent", allowed, "widget", "Widget"), false);
    assert.equal(canConfirmSchemaDelete("permanent", allowed, "Widget", "Widget"), true);
    assert.equal(canConfirmSchemaDelete("permanent", allowed, " Widget ", "Widget"), true);

    const blocked = schemaDeleteGuard({ type: "StrutRun" });
    assert.equal(canConfirmSchemaDelete("soft", blocked, "", "StrutRun"), false);
    assert.equal(canConfirmSchemaDelete("permanent", blocked, "StrutRun", "StrutRun"), false);
  });

  it("removeHistoryWhere drops all entries of a deleted node type and preserves cursor", () => {
    let h = emptyHistory<{ ref_id: string; node_type: string; name: string }>();
    h = pushHistory(h, { ref_id: "c1", node_type: "Concept", name: "Intro" });
    h = pushHistory(h, { ref_id: "w1", node_type: "Widget", name: "Bolt" });
    h = pushHistory(h, { ref_id: "w2", node_type: "Widget", name: "Nut" });
    const { history: next, current } = removeHistoryWhere(h, (e) => e.node_type === "Widget");
    assert.deepEqual(next.entries.map((e) => e.ref_id), ["c1"]);
    assert.equal(current?.ref_id, "c1");
  });
});

describe("conceptSources.fromGitByRefs: uses repos.records() once per batch without view(rec)", () => {
  it("reads open package repo URLs via records() once and never calls repos.get()", async () => {
    const { createConceptSources } = await import("../concept-sources.js");
    let recordsCalls = 0;
    let getCalls = 0;
    let isOpenCalls = 0;
    const fakeGraph = {
      namespace: "default",
      dialect: {
        node: (a: string, t: string) => `(${a}:${t})`,
        live: (a: string) => `${a}.deleted_at IS NULL`,
      },
      async query() {
        return [
          { ref_id: "r1", name: "Canvas Planning", usid: "pkg/stadeum/canvas/Canvas Planning.md@abc123" },
          { ref_id: "r2", name: "Canvas Upkeep", usid: "pkg/stadeum/canvas/Canvas Upkeep.md@def456" },
          { ref_id: "r3", name: "Code Change", usid: "pkg/stadeum/code/Code Change.md@789abc" },
        ];
      },
    } as any;
    const sources = createConceptSources({
      graph: fakeGraph,
      dataDir: "/tmp/strut-test-concept-sources",
      repos: () => ({
        async records() {
          recordsCalls++;
          return [{ package: "stadeum/canvas", url: "https://github.com/stakwork/strut-canvas" }] as any;
        },
        async isOpen() {
          isOpenCalls++;
          throw new Error("isOpen should not be called when records() is available");
        },
        async get() {
          getCalls++;
          throw new Error("get() / view(rec) should not be called during batch classification");
        },
      }),
      home: async (pkg) => (pkg === "stadeum/code" ? { repository: "github.com/stakwork/strut-code" } as any : undefined),
    });
    const found = await sources.fromGitByRefs(["r1", "r2", "r3"]);
    assert.equal(recordsCalls, 1, "records() read once for the whole batch");
    assert.equal(isOpenCalls, 0);
    assert.equal(getCalls, 0);
    assert.equal(found.get("r1")?.repository, "github.com/stakwork/strut-canvas");
    assert.equal(found.get("r2")?.repository, "github.com/stakwork/strut-canvas");
    assert.equal(found.get("r3")?.repository, "github.com/stakwork/strut-code");
  });
});


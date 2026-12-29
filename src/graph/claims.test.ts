/**
 * The claims layer: `claimStatus()` over every branch (pure), then the node
 * contract + read helpers against a live Neo4j seeded from the bundled
 * ontology fixture (Claim / Check / Evidence are jarvis types, resolved
 * from the `:Schema` meta-graph).
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { seedStrutDomain } from "./schema-seed.js";
import { SchemaResolver } from "./schema-resolver.js";
import { GraphValidationError, NodeWriter } from "./node-writer.js";
import { EdgeWriter } from "./edge-writer.js";
import { nodeCount, rawEdge, rawNode, rawWrite, setNodeProps, testBackends } from "./test-util.js";
import {
  ClaimsReader,
  SUBJECT_KINDS,
  nodeOfSubject,
  nodeSubjectName,
  activeTurnOf,
  claimStatus,
  claimsReaderFor,
  evidenceBranch,
  evidenceId,
  isEpistemicId,
  isExternalCheck,
  newEpistemicId,
  subjectName,
  subjectOf,
  type EvidenceRow,
  type SubjectRef,
} from "./claims.js";
import type { GraphBackend } from "./backend.js";
import type { JobView } from "../job-index.js";
import { conceptVersionOf, readConceptVersion } from "./concept-version.js";
import { outcomeOf } from "../knowledge.js";


// ── claimStatus (pure) ──────────────────────────────────────────────────────

const STEP: SubjectRef = { kind: "step", type: "clip/compute-times" };
const V1 = "hash-v1";
const V2 = "hash-v2";
let seq = 0;

/** One collected, observed, supporting Evidence about V2 from check `k1` —
 *  override what the case is about. `at` is epoch seconds. */
function ev(over: Partial<EvidenceRow> & { at?: number; version?: string; run?: string } = {}): EvidenceRow {
  const { at, version, run, ...rest } = over;
  seq++;
  return {
    ref_id: `ref-${seq}`,
    id: `e${String(seq).padStart(4, "0")}`,
    name: "the claim",
    evidence_status: "collected",
    evidence_mode: "observed",
    observed_at: at ?? 1000 + seq,
    claim_id: "c1",
    strength: 1,
    check_id: "k1",
    about: { kind: "step", name: "clip/compute-times", content_hash: version ?? V2 },
    ...(run ? { source: { ref_id: `run-ref-${run}`, node_type: "StrutRun", run_id: run } } : {}),
    ...rest,
  };
}

const status = (evidence: EvidenceRow[], checks: Array<{ id: string; retired_at?: number }> = [{ id: "k1" }], activeVersion: string | null = V2) =>
  claimStatus({ claim: { id: "c1" }, checks, subject: STEP, evidence, activeVersion });

describe("claimStatus (pure)", () => {
  it("no evidence → unknown, every active check unverified, never assertedOnly", () => {
    const s = status([], [{ id: "k1" }, { id: "k2" }]);
    assert.deepEqual(s, { status: "unknown", assertedOnly: false, unverified: 2, openSlot: false, slots: [] });
  });

  it("latest evidence on the active version decides: supported / refuted", () => {
    assert.equal(status([ev()]).status, "supported");
    assert.equal(status([ev({ strength: -1 })]).status, "refuted");
    // Newest wins within one stream: a fix after a failure reads supported…
    const fixed = status([ev({ strength: -1, at: 10, run: "r1" }), ev({ at: 20, run: "r2" })]);
    assert.equal(fixed.status, "supported");
    assert.equal(fixed.unverified, 0);
    // …and a regression after a pass reads refuted.
    assert.equal(status([ev({ at: 10, run: "r1" }), ev({ strength: -1, at: 20, run: "r2" })]).status, "refuted");
  });

  it("stale once the version moves on; unknown subjects' active version never matches", () => {
    const s = status([ev({ version: V1 })]);
    assert.equal(s.status, "stale");
    assert.equal(s.unverified, 1, "no evidence ABOUT the active version");
    assert.equal(s.latest?.about?.content_hash, V1);
    assert.equal(status([ev()], [{ id: "k1" }], null).status, "stale");
  });

  it("a current refutation beats a current support from another check", () => {
    const s = status([ev({ check_id: "k1", at: 50 }), ev({ check_id: "k2", strength: -1, at: 10 })], [{ id: "k1" }, { id: "k2" }]);
    assert.equal(s.status, "refuted");
    assert.equal(s.latest?.check_id, "k2", "latest is the evidence carrying the verdict");
    // An OLD-version refutation does not: only the active version's count.
    const old = status([ev({ check_id: "k1" }), ev({ check_id: "k2", strength: -1, version: V1 })], [{ id: "k1" }, { id: "k2" }]);
    assert.equal(old.status, "supported");
    assert.equal(old.unverified, 1, "k2 has nothing about the active version");
  });

  it("one run is one measurement: a foreach's failing iteration is not papered over by a later passing one", () => {
    const s = status([
      ev({ at: 10, run: "r1", strength: -1, source: { ref_id: "x", run_id: "r1", context: { path: "wf/each[0]/clip" } } }),
      ev({ at: 11, run: "r1", source: { ref_id: "x", run_id: "r1", context: { path: "wf/each[1]/clip" } } }),
    ]);
    assert.equal(s.status, "refuted");
    // A NEWER run that passes everywhere supersedes the whole older run.
    assert.equal(status([ev({ at: 10, run: "r1", strength: -1 }), ev({ at: 11, run: "r1" }), ev({ at: 20, run: "r2" })]).status, "supported");
  });

  it("a retired check's evidence is ignored — a changed instrument has measured nothing yet", () => {
    const s = status([ev({ check_id: "k-old" })], [{ id: "k-old", retired_at: 5 }, { id: "k-new" }]);
    assert.equal(s.status, "unknown");
    assert.equal(s.unverified, 1);
    // A check that does not TEST this claim at all is no different.
    assert.equal(status([ev({ check_id: "stranger" })]).status, "unknown");
  });

  it("evidence no check produced is its own stream", () => {
    const s = status([ev({ check_id: undefined, evidence_mode: "asserted" })]);
    assert.equal(s.status, "supported");
    assert.equal(s.assertedOnly, true);
    assert.equal(s.unverified, 1, "k1 itself still has nothing");
  });

  it("assertedOnly reads the evidence carrying the verdict", () => {
    assert.equal(status([ev()]).assertedOnly, false);
    assert.equal(status([ev({ evidence_mode: "asserted" })]).assertedOnly, true);
    const mixed = status([ev({ check_id: "k1", evidence_mode: "asserted" }), ev({ check_id: "k2" })], [{ id: "k1" }, { id: "k2" }]);
    assert.equal(mixed.assertedOnly, false, "one observed support is enough");
    // An observed support on an OLD version does not vouch for an asserted current one.
    const old = status([ev({ check_id: "k1", evidence_mode: "asserted" }), ev({ check_id: "k2", version: V1 })], [{ id: "k1" }, { id: "k2" }]);
    assert.equal(old.status, "supported");
    assert.equal(old.assertedOnly, true);
  });

  it("planned slots are questions, not evidence — reported as openSlot, never counted", () => {
    const slot = ev({ check_id: "k-ext", evidence_status: "planned", strength: undefined, evidence_mode: undefined, observed_at: undefined, content: undefined });
    const s = status([slot], [{ id: "k-ext" }]);
    assert.equal(s.status, "unknown");
    assert.equal(s.openSlot, true);
    assert.deepEqual(s.slots, [{ evidence_id: slot.id, check_id: "k-ext" }]);
    assert.equal(s.unverified, 1);
    // Filled: the SAME node, now collected.
    const filled = status([{ ...slot, evidence_status: "collected", evidence_mode: "asserted", strength: 1, observed_at: 99 }], [{ id: "k-ext" }]);
    assert.deepEqual([filled.status, filled.assertedOnly, filled.openSlot, filled.unverified], ["supported", true, false, 0]);
    // Evidence with no recognised evidence_status is not counted either.
    assert.equal(status([ev({ evidence_status: undefined })]).status, "unknown");
    assert.equal(status([ev({ strength: 0 })]).status, "unknown");
  });

  it("is per (claim, subject): other subjects', other claims' and un-attributed evidence are ignored", () => {
    const elsewhere = ev({ about: { kind: "step", name: "clip/other", content_hash: V2 }, strength: -1 });
    const workflowSameName = ev({ about: { kind: "workflow", name: "clip/compute-times", content_hash: V2 }, strength: -1 });
    const predecessor = ev({ claim_id: "c0", strength: -1 });
    const unattributed = ev({ about: undefined, strength: -1 });
    assert.equal(status([elsewhere, workflowSameName, predecessor, unattributed]).status, "unknown");
    assert.equal(status([elsewhere, workflowSameName, predecessor, unattributed, ev()]).status, "supported");
  });

  it("same-second verdicts order by the run that produced them (observed_at is whole seconds)", () => {
    // A pass, then the regression, inside one second: the LATER run must win.
    const pass = ev({ observed_at: 500, run: "1789000000100" });
    const regression = ev({ observed_at: 500, run: "1789000000900", strength: -1 });
    assert.equal(status([pass, regression]).status, "refuted");
    assert.equal(status([regression, pass]).status, "refuted");
    // No run at all (publish checks): when the node was written decides.
    const clean = ev({ observed_at: 500, created_at: 1000, version: V1 });
    const dirty = ev({ observed_at: 500, created_at: 2000, strength: -1 });
    assert.equal(status([clean, dirty]).status, "refuted");
    assert.equal(status([dirty, clean]).status, "refuted");
  });

  it("orders by observed_at, then created_at, then id — deterministically", () => {
    const a = ev({ observed_at: undefined, created_at: 5_000, strength: -1, run: "r1" });
    const b = ev({ observed_at: 6, run: "r2" }); // 6s = 6000ms, newer than a
    assert.equal(status([a, b]).status, "supported");
    assert.equal(status([b, a]).status, "supported");
  });
});

describe("claimStatus over a JOB subject (pure, plans/job-claims.md §2)", () => {
  const JOB: SubjectRef = { kind: "job", id: "j-1" };
  /** Evidence about one TURN of the job (its version is the run id). */
  const turn = (run: string, over: Partial<EvidenceRow> & { at?: number } = {}) => ev({ about: { kind: "job", name: "j-1", content_hash: run }, run, ...over });
  const on = (evidence: EvidenceRow[], active: string | null) => claimStatus({ claim: { id: "c1" }, checks: [{ id: "k1" }], subject: JOB, evidence, activeVersion: active });

  it("the version is the turn: supported on the active turn, stale once a newer line is recorded, refuted wins, the newest measurement on one turn decides", () => {
    assert.equal(on([turn("1700")], "1700").status, "supported");
    const moved = on([turn("1700")], "1701");
    assert.deepEqual([moved.status, moved.unverified], ["stale", 1]);
    assert.equal(on([turn("1700", { at: 10 }), turn("1700", { at: 20, strength: -1 })], "1700").status, "refuted");
    // An explicit re-verify APPENDS (`job:<id>#1`): a pod that was restarting is up now.
    assert.equal(on([turn("1700", { at: 10, strength: -1 }), turn("1700", { at: 20 })], "1700").status, "supported");
    assert.equal(on([], "1700").status, "unknown");
    assert.equal(on([turn("1700")], null).status, "stale", "no index → no active turn: never supported");
    assert.equal(on([ev({ about: { kind: "step", name: "j-1", content_hash: "1700" } })], "1700").status, "unknown", "a step of the same name is another subject");
  });

  it("activeTurnOf is the newest TOP-LEVEL run as the index lists them; subjectOf / subjectName round-trip the third kind", () => {
    assert.equal(activeTurnOf([{ runId: "1702", parentRunId: "1701" }, { runId: "1701" }, { runId: "1700" }]), "1701");
    assert.equal(activeTurnOf([{ runId: "1702", parentRunId: "1701" }]), null);
    assert.equal(activeTurnOf([]), null);
    assert.deepEqual(SUBJECT_KINDS, ["step", "workflow", "job", "concept", "app", "node"]);
    for (const kind of SUBJECT_KINDS) assert.equal(subjectName(subjectOf(kind, "x/y")), "x/y");
    assert.deepEqual(subjectOf("job", "j-1"), { kind: "job", id: "j-1" });
    assert.deepEqual(subjectOf("concept", "Planning"), { kind: "concept", name: "Planning" });
    // A node a package keeps is `<Type>/<name>`: the name may hold a slash, the type may not.
    assert.equal(nodeSubjectName("Workspace", "stadeum"), "Workspace/stadeum");
    assert.deepEqual(nodeOfSubject("Repository/github.com/acme/app"), { type: "Repository", name: "github.com/acme/app" });
    for (const bad of ["stadeum", "/stadeum", "Workspace/", "Work space/x", "9Lives/x"]) assert.equal(nodeOfSubject(bad), null, bad);
    assert.throws(() => nodeSubjectName("Work space", "x"), /not a graph type's name/);
    // Never strut's own type: as one, a node would be that app, workflow or page under another kind.
    for (const own of ["StrutApp", "StrutAppVersion", "StrutWorkflow", "StrutStep", "StrutJob", "StrutRun", "Concept", "Claim", "Check", "Evidence", "TestCase", "Thing", "StrutChat"]) {
      assert.equal(nodeOfSubject(`${own}/x`), null, own);
      assert.throws(() => nodeSubjectName(own, "x"), /strut's own type/, own);
    }
  });
});

describe("a CONCEPT subject (pure)", () => {
  const PAGE: SubjectRef = { kind: "concept", name: "Planning" };
  const read = (version: string, over: Partial<EvidenceRow> & { at?: number; run?: string } = {}) => ev({ about: { kind: "concept", name: "Planning", content_hash: version }, ...over });
  const on = (evidence: EvidenceRow[], active: string | null) => claimStatus({ claim: { id: "c1" }, checks: [{ id: "k1" }], subject: PAGE, evidence, activeVersion: active });

  it("the version is what a run read: supported on the page as it is, stale once the page (or a child's line in it) changed, refuted wins", () => {
    assert.equal(on([read("p1")], "p1").status, "supported");
    assert.deepEqual([on([read("p1")], "p2").status, on([read("p1")], "p2").unverified], ["stale", 1]);
    assert.equal(on([read("p1", { at: 10, run: "r1" }), read("p1", { at: 20, run: "r2", strength: -1 })], "p1").status, "refuted");
    assert.equal(on([read("p1", { strength: -1 }), read("p2", { at: 5000, run: "r9" })], "p2").status, "supported", "the edit answered it");
    assert.equal(on([read("p1")], null).status, "stale", "the page is gone: never supported");
    assert.equal(on([ev({ about: { kind: "workflow", name: "Planning", content_hash: "p1" } })], "p1").status, "unknown", "a workflow of the same name is another subject");
  });

  it("status is per branch (item d): main counts main's works, a branch its own since it was made — one bad trial never marks main refuted, an unedited copy at main's version reads apart", () => {
    const onBranch = (branch: string, run: string, over: Partial<EvidenceRow> & { at?: number } = {}) =>
      read("p1", { run, ...over, source: { ref_id: `run-ref-${run}`, node_type: "StrutRun", run_id: run, context: { version: "p1", branch } } });
    const mainGood = read("p1", { at: 10, run: "1000" });
    const trialBad = onBranch("try", "2000", { at: 20, strength: -1 });
    const at = (evidence: EvidenceRow[], active: string | null, where: { branch?: string; since?: number } = {}) =>
      claimStatus({ claim: { id: "c1" }, checks: [{ id: "k1" }], subject: PAGE, evidence, activeVersion: active, ...where });
    assert.equal(evidenceBranch(trialBad), "try");
    assert.equal(evidenceBranch(mainGood), undefined);
    assert.equal(at([mainGood, trialBad], "p1").status, "supported", "main: the branch's refutation does not count");
    assert.equal(at([mainGood, trialBad], "p1", { branch: "try" }).status, "refuted", "the branch: its own, at its page's version (the same as main's)");
    assert.equal(at([mainGood], "p1", { branch: "try" }).status, "unknown", "main's evidence is not the branch's");
    assert.equal(at([trialBad], "p1", { branch: "other" }).status, "unknown", "nor another branch's");
    // A name made again after a drop starts clean: a run that started before it was made is the old one's.
    assert.equal(at([trialBad], "p1", { branch: "try", since: 1500 }).status, "refuted");
    assert.equal(at([trialBad], "p1", { branch: "try", since: 2001 }).status, "unknown");
    // Every kind is read per branch (specs/EVAL_SPEC.md §4): a branch's params
    // change how a step or workflow runs, so its verdicts count there alone.
    const step = { ...ev({ run: "3000", strength: -1 }), source: { ref_id: "r", node_type: "StrutRun", run_id: "3000", context: { branch: "try" } } };
    assert.equal(claimStatus({ claim: { id: "c1" }, checks: [{ id: "k1" }], subject: STEP, evidence: [step], activeVersion: V2 }).status, "unknown", "main: the branch's run does not count");
    assert.equal(claimStatus({ claim: { id: "c1" }, checks: [{ id: "k1" }], subject: STEP, evidence: [step], activeVersion: V2, branch: "try" }).status, "refuted", "the branch: its own");
  });

  it("the compare's outcome: two-sided Fisher exact p < 0.05 decides better/worse; underpowered counts read same", () => {
    // 4/4 vs 0/4: two-sided p = 2/70 = 0.0286 < 0.05 → significant.
    assert.equal(outcomeOf({ supports: 0, refutes: 4 }, { supports: 4, refutes: 0 }), "better");
    assert.equal(outcomeOf({ supports: 4, refutes: 0 }, { supports: 0, refutes: 4 }), "worse");
    // 3/3 vs 0/3: two-sided p = 2/20 = 0.1 → same.
    assert.equal(outcomeOf({ supports: 0, refutes: 3 }, { supports: 3, refutes: 0 }), "same");
    // 2/3 vs 2/2: two-sided p = 1 → same.
    assert.equal(outcomeOf({ supports: 2, refutes: 1 }, { supports: 2, refutes: 0 }), "same");
    assert.equal(outcomeOf({ supports: 1, refutes: 1 }, { supports: 2, refutes: 2 }), "same");
    assert.equal(outcomeOf({ supports: 4, refutes: 0 }, { supports: 0, refutes: 0 }), "unmeasured");
  });

  it("conceptVersionOf: the page and its children's names and descriptions, whatever order they were read in", () => {
    const page = { name: "Personal", description: "How the person likes things done", docs: "Be brief.", children: [{ name: "Communication Style", description: "tone" }, { name: "Travel" }] };
    const v = conceptVersionOf(page);
    assert.match(v, /^[a-f0-9]{12}$/);
    assert.equal(conceptVersionOf({ ...page, children: [...page.children].reverse() }), v);
    assert.equal(conceptVersionOf({ ...page, description: null, children: [{ name: "Travel", description: "" }, page.children[0]!] }), conceptVersionOf({ ...page, description: undefined }), "absent, null and empty read alike");
    for (const changed of [
      { ...page, docs: "Be brief. No greeting." },
      { ...page, description: "How Tom likes things done" },
      { ...page, name: "Tom" },
      { ...page, children: [{ name: "Communication Style", description: "open this before writing to anyone" }, { name: "Travel" }] },
      { ...page, children: [page.children[0]!] },
      { ...page, children: [...page.children, { name: "Food" }] },
    ]) assert.notEqual(conceptVersionOf(changed), v);
  });
});

describe("claim ids (pure)", () => {
  it("claim/check ids are lowercase alphanumeric, so node_key sanitizing cannot collide two", () => {
    const made = Array.from({ length: 500 }, () => newEpistemicId());
    const ids = new Set(made);
    assert.equal(ids.size, 500);
    for (const id of ids) assert.match(id, /^[a-z0-9]{32}$/);
    assert.deepEqual([...made].sort(), made, "time-sortable: id order is creation order, even within one millisecond");
    assert.ok(isEpistemicId("ab1") && !isEpistemicId("aB-1") && !isEpistemicId("") && !isEpistemicId(7));
  });

  it("Evidence.id is deterministic over (check, run, path)", () => {
    const id = evidenceId("k1", "run-1", "wf/clip");
    assert.match(id, /^[a-f0-9]{32}$/);
    assert.equal(evidenceId("k1", "run-1", "wf/clip"), id);
    assert.notEqual(evidenceId("k1", "run-1", "wf/each[1]/clip"), id);
    assert.notEqual(evidenceId("k2", "run-1", "wf/clip"), id);
    assert.notEqual(evidenceId("k1", "run-2", "wf/clip"), id);
  });

  it("the gate: no graph behind the workspace → no claims layer", () => {
    assert.equal(claimsReaderFor({}), null);
    assert.ok(claimsReaderFor({ graph: { bolt: {} } as unknown as GraphBackend }) instanceof ClaimsReader);
    assert.ok(isExternalCheck({}) && !isExternalCheck({ step_type: "exec" }));
  });
});

// ── Live graph ──────────────────────────────────────────────────────────────

for (const tb of testBackends()) {
  describe(`claims graph: node contract + reads on ${tb.name}`, { skip: tb.skip }, () => {
    const neo = tb.kind === "neo4j";
    let backend: GraphBackend;
    let nodes: NodeWriter;
    let edges: EdgeWriter;
    let reader: ClaimsReader;
    const now = Math.trunc(Date.now() / 1000);
    const ref: Record<string, string> = {};
    const d = () => backend.dialect;

    before(async () => {
      backend = await tb.open();
      await tb.wipe(backend);
      await seedStrutDomain(backend);
      nodes = backend.nodes;
      edges = backend.edges;
      reader = new ClaimsReader(backend);

      // A step with two versions (v2 active), a workflow, and a run of the step.
      const made = await nodes.writeMany([
        { type: "StrutStep", data: { step_type: "clip/compute-times", active_version: V2 } },
        { type: "StrutStepVersion", data: { step_type: "clip/compute-times", content_hash: V1, published_at: now - 100 } },
        { type: "StrutStepVersion", data: { step_type: "clip/compute-times", content_hash: V2, published_at: now - 50 } },
        { type: "StrutWorkflow", data: { name: "youtube-clip", active_version: "wf-hash" } },
        { type: "StrutRun", data: { run_id: "run-1", workflow_name: "step:clip/compute-times", run_status: "success", started_at: now - 10 } },
      ]);
      [ref["step"], ref["v1"], ref["v2"], ref["wf"], ref["run"]] = made.map((m) => m.ref_id);
    });
    after(async () => {
      await tb.close(backend);
    });

    it("writes Claim / Check / Evidence through the ordinary writers (migration 124 + 125 shapes)", async () => {
      // No speaker_name; two claims with the same text and different ids.
      const text = "computes start/end inside the video's duration";
      const [c1, c2] = await nodes.writeMany(
        [
          { type: "Claim", data: { id: "c1", name: text, claim_text: text, belief_valid_from: now - 40 } },
          { type: "Claim", data: { id: "c2", name: text, claim_text: text, speaker_name: "ai", belief_valid_from: now - 30 } },
        ],
        "create",
      );
      assert.deepEqual([c1!.outcome, c2!.outcome, c1!.key, c2!.key], ["created", "created", "claim-c1", "claim-c2"]);
      ref["c1"] = c1!.ref_id;
      ref["c2"] = c2!.ref_id;
      assert.equal((await rawNode(backend, ref["c1"]))!.type, "Claim");
      if (neo) {
        const labels = await backend.query(`MATCH (c:Claim {id: "c1"}) RETURN labels(c) AS l`);
        assert.deepEqual([...(labels[0]!["l"] as string[])].sort(), ["Claim", "Data_Bank", "Domain_epistemic", "Node"]);
      }
      await assert.rejects(
        nodes.write({ type: "Claim", data: { name: text, claim_text: text } }),
        (e: unknown) => e instanceof GraphValidationError && e.code === "MISSING_REQUIRED",
        "id is the identity",
      );

      // On Ladybug when a check was written is the node's core created_at, the
      // writer's: a caller cannot give one. (jarvis's Check on Neo4j declares
      // its own, which the writer stamps in seconds.)
      if (!neo) {
        await assert.rejects(
          nodes.write({ type: "Check", data: { id: "k0", name: "stamped", step_type: "exec", created_at: 1 } }),
          (e: unknown) => e instanceof GraphValidationError && e.code === "UNKNOWN_ATTRIBUTE" && e.attribute === "created_at",
        );
      }
      const [k1, kOld, kExt] = await nodes.writeMany([
        { type: "Check", data: { id: "k1", name: "bounds", step_type: "exec", step_config: '{"command":"true"}', run_when: "run", policy: "always", publisher: "ai" } },
        { type: "Check", data: { id: "kold", name: "bounds (old)", step_type: "exec", retired_at: now - 41 } },
        { type: "Check", data: { id: "kext", name: "listen", description: "does the cut sound natural — code cannot hear", policy: "on_change"} },
      ]);
      ref["k1"] = k1!.ref_id;
      if (neo) {
        // jarvis's Check keeps its own required created_at, in seconds, beside the row's ms.
        const [k] = await backend.query(`MATCH (k:Check {id: "k1"}) RETURN k.created_at AS own, k.date_added_to_graph AS row`);
        assert.equal(Number(k!["own"]), Math.floor(Number(k!["row"]) / 1000));
      }
      ref["kold"] = kOld!.ref_id;
      ref["kext"] = kExt!.ref_id;

      const written = await edges.writeMany([
        // One claim ABOUT two subjects (many-to-many); both claims about the step.
        { edge: "ABOUT", source_ref_id: ref["c1"]!, target_ref_id: ref["step"]! },
        { edge: "ABOUT", source_ref_id: ref["c1"]!, target_ref_id: ref["wf"]! },
        { edge: "ABOUT", source_ref_id: ref["c2"]!, target_ref_id: ref["step"]! },
        { edge: "TESTS", source_ref_id: ref["k1"]!, target_ref_id: ref["c1"]! },
        { edge: "TESTS", source_ref_id: ref["kold"]!, target_ref_id: ref["c1"]! },
        { edge: "TESTS", source_ref_id: ref["kext"]!, target_ref_id: ref["c1"]! },
        { edge: "SUPERSEDES", source_ref_id: ref["k1"]!, target_ref_id: ref["kold"]! },
      ]);
      assert.ok(written.every((w) => w.created));
      // ABOUT is schema-validated (it is NOT a generic token): only Claim and Evidence may point with it.
      await assert.rejects(
        edges.write({ edge: "ABOUT", source_ref_id: ref["k1"]!, target_ref_id: ref["step"]! }),
        (e: unknown) => e instanceof GraphValidationError && e.code === "WRONG_TYPE",
      );
    });

    const k1Created = (checks: Array<{ created_at: number }>) => checks[0]!.created_at;
    it("claimsFor / checksFor read active nodes; retired ones only on request", async () => {
      assert.deepEqual((await reader.claimsFor(STEP)).map((c) => c.id), ["c1", "c2"]);
      assert.deepEqual((await reader.claimsFor({ kind: "workflow", name: "youtube-clip" })).map((c) => c.id), ["c1"]);
      assert.deepEqual(await reader.claimsFor({ kind: "step", type: "nope" }), []);
      const c1 = (await reader.claimsFor(STEP))[0]!;
      assert.equal(c1.speaker_name, undefined);
      assert.equal(c1.belief_valid_from, now - 40);
      assert.equal(c1.ref_id, ref["c1"]);

      assert.deepEqual((await reader.checksFor("c1")).map((k) => k.id), ["k1", "kext"]);
      // Written in one batch, so one created_at: the id breaks the tie.
      assert.deepEqual((await reader.checksFor("c1", { includeRetired: true })).map((k) => k.id), ["k1", "kext", "kold"]);
      assert.ok(Math.abs(k1Created(await reader.checksFor("c1")) - Math.floor(Date.now() / 1000)) < 600, "a check's created_at is the node's, in seconds");
      const [k1, kext] = await reader.checksFor("c1");
      assert.deepEqual([k1!.step_type, k1!.policy, k1!.publisher, isExternalCheck(k1!)], ["exec", "always", "ai", false]);
      assert.ok(isExternalCheck(kext!) && kext!.description);

      assert.equal(await reader.activeVersion(STEP), V2);
      assert.equal(await reader.activeVersion({ kind: "step", type: "nope" }), null);
      assert.deepEqual(
        (await reader.subjectsOf("c1")).map((s) => [s.subject.kind, s.ref_id]),
        [["step", ref["step"]], ["workflow", ref["wf"]]],
      );
      assert.deepEqual((await reader.claimsTestedBy("k1")).map((c) => c.id), ["c1"]);

      // Retiring a claim (belief_valid_to) drops it from the default read; history stays.
      await nodes.update(ref["c2"]!, { set: { belief_valid_to: now } });
      assert.deepEqual((await reader.claimsFor(STEP)).map((c) => c.id), ["c1"]);
      assert.deepEqual((await reader.claimsFor(STEP, { includeRetired: true })).map((c) => c.id), ["c1", "c2"]);
    });

    it("evidence → status: unknown → supported → stale on a new version → refuted; deleted evidence is invisible", async () => {
      const before = await reader.statusFor(STEP);
      assert.deepEqual(before.map((r) => [r.claim.id, r.status.status, r.status.unverified]), [["c1", "unknown", 2]]);

      // What the verify pass will write: Evidence + EVIDENCED_BY{strength} + PRODUCED_BY + ABOUT + HAS_SOURCE.
      const id = evidenceId("k1", "run-1", "step");
      const e1 = await nodes.write({ type: "Evidence", data: { id, name: "computes start/end…", content: "start=12 end=31 duration=95", evidence_mode: "observed", evidence_status: "collected", observed_at: now - 5 } }, "create");
      assert.equal(e1.key, `evidence-${id}`);
      const context = JSON.stringify({ path: "step", cassette: "replay", checkVersion: "exec" });
      await edges.writeMany([
        { edge: "EVIDENCED_BY", source_ref_id: ref["c1"]!, target_ref_id: e1.ref_id, properties: { strength: 1 } },
        { edge: "PRODUCED_BY", source_ref_id: e1.ref_id, target_ref_id: ref["k1"]! },
        { edge: "ABOUT", source_ref_id: e1.ref_id, target_ref_id: ref["v2"]! },
        { edge: "HAS_SOURCE", source_ref_id: e1.ref_id, target_ref_id: ref["run"]!, properties: { context } },
      ]);
      // A second pass over the same (check, run, path) is a no-op by construction.
      const again = await nodes.write({ type: "Evidence", data: { id, name: "x", content: "DIFFERENT", evidence_status: "collected" } }, "create");
      assert.deepEqual([again.outcome, again.ref_id], ["existing", e1.ref_id]);

      const [row] = await reader.evidenceFor("c1", STEP);
      assert.equal(typeof row!.edge_ref_id, "string", "the EVIDENCED_BY edge — what muting a slot mutes");
      assert.deepEqual(
        { ...row, created_at: undefined, edge_ref_id: undefined },
        {
          edge_ref_id: undefined,
          ref_id: e1.ref_id, id, name: "computes start/end…", content: "start=12 end=31 duration=95",
          evidence_mode: "observed", evidence_status: "collected", observed_at: now - 5, created_at: undefined,
          claim_id: "c1", strength: 1, check_id: "k1",
          about: { kind: "step", name: "clip/compute-times", content_hash: V2 },
          source: { ref_id: ref["run"], node_type: "StrutRun", run_id: "run-1", run_key: "step:clip/compute-times", context: { path: "step", cassette: "replay", checkVersion: "exec" } },
        },
      );
      assert.deepEqual(await reader.evidenceFor("c1", { kind: "workflow", name: "youtube-clip" }), [], "same claim, other subject: its own status");

      let s = (await reader.statusFor(STEP))[0]!.status;
      assert.deepEqual([s.status, s.assertedOnly, s.unverified, s.openSlot], ["supported", false, 1, false]);
      assert.equal(s.latest?.source?.context?.checkVersion, "exec");
      assert.equal((await reader.statusFor({ kind: "workflow", name: "youtube-clip" }))[0]!.status.status, "unknown");

      // The run view: every verdict on the step's runs, keyed by the run.
      const byRun = await reader.evidenceForRuns("step:clip/compute-times");
      assert.deepEqual(byRun.map((e) => [e.claim_id, e.claim_text.slice(0, 8), e.source?.run_id, e.strength]), [["c1", "computes", "run-1", 1]]);
      assert.deepEqual(await reader.evidenceForRuns("step:clip/compute-times", { runId: "nope" }), []);
      // A check that tests two claims writes one node both reach: two rows,
      // each joined to the node's check, version and source.
      const shared = await edges.write({ edge: "EVIDENCED_BY", source_ref_id: ref["c2"]!, target_ref_id: e1.ref_id, properties: { strength: 1 } });
      assert.deepEqual(
        (await reader.evidenceForRuns("step:clip/compute-times")).map((e) => [e.claim_id, e.check_id, e.about?.content_hash, e.source?.run_id]),
        [["c1", "k1", V2, "run-1"], ["c2", "k1", V2, "run-1"]],
      );
      await edges.delete(shared.ref_id);

      // Publish v3 → the evidence is about an older version.
      await nodes.update(ref["step"]!, { set: { active_version: "hash-v3" } });
      s = (await reader.statusFor(STEP))[0]!.status;
      assert.deepEqual([s.status, s.unverified], ["stale", 2]);
      await nodes.update(ref["step"]!, { set: { active_version: V2 } });

      // The retired check's refutation on the active version never counts.
      const eOld = await nodes.write({ type: "Evidence", data: { id: evidenceId("kold", "run-1", "step"), name: "old instrument", content: "nope", evidence_mode: "observed", evidence_status: "collected", observed_at: now - 1 } });
      await edges.writeMany([
        { edge: "EVIDENCED_BY", source_ref_id: ref["c1"]!, target_ref_id: eOld.ref_id, properties: { strength: -1 } },
        { edge: "PRODUCED_BY", source_ref_id: eOld.ref_id, target_ref_id: ref["kold"]! },
        { edge: "ABOUT", source_ref_id: eOld.ref_id, target_ref_id: ref["v2"]! },
      ]);
      assert.equal((await reader.statusFor(STEP))[0]!.status.status, "supported");

      // An asserted refutation with no check (add_evidence) on the active version wins.
      const eSay = await nodes.write({ type: "Evidence", data: { id: newEpistemicId(), name: "assistant looked", content: "end > duration on a 20s video", evidence_mode: "asserted", evidence_status: "collected", observed_at: now } });
      const said = await edges.writeMany([
        { edge: "EVIDENCED_BY", source_ref_id: ref["c1"]!, target_ref_id: eSay.ref_id, properties: { strength: -1 } },
        { edge: "ABOUT", source_ref_id: eSay.ref_id, target_ref_id: ref["v2"]! },
      ]);
      s = (await reader.statusFor(STEP))[0]!.status;
      assert.deepEqual([s.status, s.assertedOnly, s.latest?.check_id], ["refuted", true, undefined]);

      if (neo) {
        // A legacy muted EVIDENCED_BY edge → invisible to every read (the file has no edge flags).
        await rawWrite(backend, `MATCH ()-[r {ref_id: $r}]->() SET r.is_muted = true`, { r: said[0]!.ref_id });
        assert.equal((await reader.statusFor(STEP))[0]!.status.status, "supported");
        assert.ok(!(await reader.evidenceFor("c1")).some((e) => e.ref_id === eSay.ref_id));
        await rawWrite(backend, `MATCH ()-[r {ref_id: $r}]->() SET r.is_muted = null`, { r: said[0]!.ref_id });
        assert.equal((await reader.statusFor(STEP))[0]!.status.status, "refuted");
      }
      // Evidence whose node carries `deleted_at` is invisible too.
      await setNodeProps(backend, eSay.ref_id, { deleted_at: 1 });
      assert.equal((await reader.statusFor(STEP))[0]!.status.status, "supported");
      assert.ok(!(await reader.evidenceFor("c1")).some((e) => e.ref_id === eSay.ref_id));
    });

    it("an external check's planned slot: EVIDENCED_BY with no strength, openSlot, filled in place", async () => {
      const id = evidenceId("kext", "run-1", "step");
      const slot = await nodes.write({ type: "Evidence", data: { id, name: "computes start/end…", description: "does the cut sound natural — run run-1, step", evidence_status: "planned" } }, "create");
      const [eb] = await edges.writeMany([
        { edge: "EVIDENCED_BY", source_ref_id: ref["c1"]!, target_ref_id: slot.ref_id },
        { edge: "PRODUCED_BY", source_ref_id: slot.ref_id, target_ref_id: ref["kext"]! },
        { edge: "ABOUT", source_ref_id: slot.ref_id, target_ref_id: ref["v2"]! },
        { edge: "HAS_SOURCE", source_ref_id: slot.ref_id, target_ref_id: ref["run"]!, properties: { context: JSON.stringify({ path: "step" }) } },
      ]);
      assert.equal((await rawEdge(backend, eb!.ref_id))!.props["strength"], undefined, "an unanswered question has no strength");

      let s = (await reader.statusFor(STEP))[0]!.status;
      assert.deepEqual([s.status, s.openSlot, s.unverified], ["supported", true, 1]);
      assert.deepEqual(s.slots, [{ evidence_id: id, check_id: "kext" }]);

      // Fill: the SAME node patched to collected, the edge patched to ±1.
      await nodes.update(slot.ref_id, { set: { content: "sounds clean", evidence_status: "collected", evidence_mode: "asserted", observed_at: now + 1 } });
      await edges.update({ ref_id: eb!.ref_id }, { set: { strength: 1 } });
      s = (await reader.statusFor(STEP))[0]!.status;
      assert.deepEqual([s.status, s.openSlot, s.unverified, s.assertedOnly], ["supported", false, 0, false]);
      const same = await backend.query(`MATCH ${d().node("e", "Evidence", { id: "$id" })} RETURN count(e) AS c`, { id });
      assert.equal(Number(same[0]!["c"]), 1, "the SAME node");
      assert.equal(await nodeCount(backend, "Evidence"), 3, "e1, the retired check's, the slot — the deleted one is not live");
    });

    it("a JOB subject (plans/job-claims.md §1–§2): the claim hangs off StrutJob, the evidence is ABOUT the turn's StrutRun, the active version is the index's newest turn", async () => {
      const [job, turn1, noJob] = await nodes.writeMany([
        { type: "StrutJob", data: { job_id: "j-1", title: "Settings page", started_at: now - 100 } },
        { type: "StrutRun", data: { run_id: "1700", job: "j-1", workflow_name: "job", run_status: "success", started_at: now - 20 } },
        { type: "StrutRun", data: { run_id: "1690", workflow_name: "job", run_status: "success", started_at: now - 30 } },
      ]);
      const [cj] = await nodes.writeMany([{ type: "Claim", data: { id: "cj", name: "the settings page renders", claim_text: "the settings page renders", speaker_name: "ai", belief_valid_from: now - 9 } }], "create");
      const [kj] = await nodes.writeMany([{ type: "Check", data: { id: "kj", name: "page", step_type: "http/verify", step_config: "{}", policy: "manual" } }]);
      await edges.writeMany([
        { edge: "ABOUT", source_ref_id: cj!.ref_id, target_ref_id: job!.ref_id },
        { edge: "TESTS", source_ref_id: kj!.ref_id, target_ref_id: cj!.ref_id },
      ]);
      const JOB: SubjectRef = { kind: "job", id: "j-1" };
      let runs: JobView["runs"] = [{ workflow: "job", runId: "1700", at: "", status: "success" }];
      const jobs = { runs: async (id: string) => (id === "j-1" ? runs : null) };
      const withIndex = new ClaimsReader(backend, { jobs });

      assert.deepEqual((await reader.subjectsOf("cj")).map((s) => [s.subject, s.ref_id]), [[JOB, job!.ref_id]]);
      assert.deepEqual((await reader.claimsFor(JOB)).map((c) => c.id), ["cj"]);
      assert.equal(await reader.subjectRefId(JOB), job!.ref_id);
      assert.equal(await reader.subjectRefId({ kind: "job", id: "nope" }), null);
      assert.equal(await reader.activeVersion(JOB), null, "no index: no active turn");
      assert.equal(await withIndex.activeVersion(JOB), "1700");
      assert.equal(await withIndex.versionRefId({ kind: "job", name: "j-1", content_hash: "1700" }), turn1!.ref_id);
      assert.equal(await withIndex.versionRefId({ kind: "job", name: "j-1", content_hash: "1690" }), null, "a run that carries no job is no turn of it");

      // What the pass writes for a job: ABOUT the turn, sourced to the same
      // run, the turn in the context, the screenshot's url on the source.
      const eid = evidenceId("kj", "1700", "job:j-1#0");
      const e = await nodes.write(
        { type: "Evidence", data: { id: eid, name: "the settings page renders", content: "GET …/settings → 200", evidence_mode: "observed", evidence_status: "collected", observed_at: now - 5 } },
        "create",
      );
      await edges.writeMany([
        { edge: "EVIDENCED_BY", source_ref_id: cj!.ref_id, target_ref_id: e.ref_id, properties: { strength: 1 } },
        { edge: "PRODUCED_BY", source_ref_id: e.ref_id, target_ref_id: kj!.ref_id },
        { edge: "ABOUT", source_ref_id: e.ref_id, target_ref_id: turn1!.ref_id },
        { edge: "HAS_SOURCE", source_ref_id: e.ref_id, target_ref_id: turn1!.ref_id, properties: { context: JSON.stringify({ turn: "1700", checkVersion: "http/verify", file: "shots/001.png" }), post_url: "/jobs/j-1/files/shots/001.png" } },
      ]);
      // Evidence ABOUT a run with no job reads back about nothing.
      const strayId = newEpistemicId();
      const stray = await nodes.write({ type: "Evidence", data: { id: strayId, name: "stray", content: "x", evidence_mode: "observed", evidence_status: "collected", observed_at: now - 4 } });
      await edges.writeMany([
        { edge: "EVIDENCED_BY", source_ref_id: cj!.ref_id, target_ref_id: stray.ref_id, properties: { strength: -1 } },
        { edge: "ABOUT", source_ref_id: stray.ref_id, target_ref_id: noJob!.ref_id },
      ]);

      const all = await withIndex.evidenceFor("cj");
      assert.deepEqual(all.find((x) => x.id === strayId)!.about, undefined);
      const [row] = await withIndex.evidenceFor("cj", JOB);
      assert.deepEqual(
        [row!.id, row!.about, row!.source?.run_id, row!.source?.context, row!.source?.post_url],
        [eid, { kind: "job", name: "j-1", content_hash: "1700" }, "1700", { turn: "1700", checkVersion: "http/verify", file: "shots/001.png" }, "/jobs/j-1/files/shots/001.png"],
      );
      assert.deepEqual(await withIndex.evidenceFor("cj", { kind: "workflow", name: "j-1" }), [], "a workflow of the same name is another subject");
      let [s] = await withIndex.statusFor(JOB);
      assert.deepEqual([s!.status.status, s!.status.unverified, s!.status.latest?.id], ["supported", 0, eid]);
      // A second turn recorded (at run.start, so a turn in flight counts) → stale.
      runs = [{ workflow: "job", runId: "1701", at: "", status: "running" }, ...runs];
      [s] = await withIndex.statusFor(JOB);
      assert.deepEqual([s!.status.status, s!.status.unverified], ["stale", 1]);
      // A child run is not a turn.
      runs = [{ workflow: "pod-pr", runId: "1702", at: "", status: "running", parentRunId: "1701" }, ...runs];
      assert.equal(await withIndex.activeVersion(JOB), "1701");
    });

    it("a CONCEPT subject: the claim hangs off the Concept, the evidence is ABOUT it at the version its source recorded, and the active version is what opening the page returns now", async () => {
      const [page, style, travel, other, turn] = await nodes.writeMany([
        { type: "Concept", data: { name: "Personal", description: "How the person likes things done", docs: "Be brief." } },
        { type: "Concept", data: { name: "Communication Style", description: "tone", docs: "No greeting. Sign off with a dash." } },
        { type: "Concept", data: { name: "Travel", docs: "Window seat." } },
        { type: "Concept", data: { name: "Glossary", docs: "Terms." } },
        { type: "StrutRun", data: { run_id: "1800", workflow_name: "orchestrator", run_status: "success", started_at: now - 20 } },
      ]);
      await edges.writeMany([
        { edge: "PARENT_OF", source_ref_id: page!.ref_id, target_ref_id: style!.ref_id },
        { edge: "PARENT_OF", source_ref_id: page!.ref_id, target_ref_id: travel!.ref_id },
      ]);
      const text = "a turn that writes a message opens Communication Style";
      const [cc] = await nodes.writeMany([{ type: "Claim", data: { id: "cc", name: text, claim_text: text, speaker_name: "evan", belief_valid_from: now - 9 } }], "create");
      const [kc] = await nodes.writeMany([{ type: "Check", data: { id: "kc", name: "opened", step_type: "pack", step_config: "{}", policy: "always" } }]);
      await edges.writeMany([
        { edge: "ABOUT", source_ref_id: cc!.ref_id, target_ref_id: page!.ref_id },
        { edge: "TESTS", source_ref_id: kc!.ref_id, target_ref_id: cc!.ref_id },
      ]);
      const PAGE: SubjectRef = { kind: "concept", name: "Personal" };

      assert.deepEqual((await reader.subjectsOf("cc")).map((s) => [s.subject, s.ref_id]), [[PAGE, page!.ref_id]]);
      assert.deepEqual((await reader.claimsFor(PAGE)).map((c) => c.id), ["cc"]);
      assert.deepEqual(await reader.claimedSubjects("concept"), ["Personal"]);
      assert.equal(await reader.subjectRefId(PAGE), page!.ref_id);
      assert.equal(await reader.subjectRefId({ kind: "concept", name: "Nope" }), null);
      assert.equal(await reader.activeVersion({ kind: "concept", name: "Nope" }), null);

      // The version: one function, the page and the lines its children show in it.
      const v1 = await reader.activeVersion(PAGE);
      assert.equal(v1, conceptVersionOf({ name: "Personal", description: "How the person likes things done", docs: "Be brief.", children: [{ name: "Travel" }, { name: "Communication Style", description: "tone" }] }));
      assert.equal(await readConceptVersion(backend, page!.ref_id), v1);
      assert.equal(await readConceptVersion(backend, "no-such-ref"), null);
      // A Concept keeps no node per version: the version node IS the Concept.
      assert.equal(await reader.versionRefId({ kind: "concept", name: "Personal", content_hash: v1! }), page!.ref_id);
      assert.equal(await reader.versionRefId({ kind: "concept", name: "Personal", content_hash: "an older one" }), page!.ref_id);

      // What the pass writes: ABOUT the Concept, sourced to the run that read it, the version on the source.
      const eid = evidenceId("kc", "1800", "concept:Personal");
      const e = await nodes.write({ type: "Evidence", data: { id: eid, name: text, content: "opened: Communication Style", evidence_mode: "observed", evidence_status: "collected", observed_at: now - 5 } }, "create");
      await edges.writeMany([
        { edge: "EVIDENCED_BY", source_ref_id: cc!.ref_id, target_ref_id: e.ref_id, properties: { strength: 1 } },
        { edge: "PRODUCED_BY", source_ref_id: e.ref_id, target_ref_id: kc!.ref_id },
        { edge: "ABOUT", source_ref_id: e.ref_id, target_ref_id: page!.ref_id },
        { edge: "HAS_SOURCE", source_ref_id: e.ref_id, target_ref_id: turn!.ref_id, properties: { context: JSON.stringify({ path: "concept:Personal", version: v1, checkVersion: "pack" }) } },
      ]);
      // Evidence about the Concept whose source recorded no version is about nothing: never guessed.
      const strayId = newEpistemicId();
      const stray = await nodes.write({ type: "Evidence", data: { id: strayId, name: "stray", content: "x", evidence_mode: "observed", evidence_status: "collected", observed_at: now - 4 } });
      await edges.writeMany([
        { edge: "EVIDENCED_BY", source_ref_id: cc!.ref_id, target_ref_id: stray.ref_id, properties: { strength: -1 } },
        { edge: "ABOUT", source_ref_id: stray.ref_id, target_ref_id: page!.ref_id },
        { edge: "HAS_SOURCE", source_ref_id: stray.ref_id, target_ref_id: turn!.ref_id, properties: { context: JSON.stringify({ path: "concept:Personal" }) } },
      ]);

      assert.deepEqual((await reader.evidenceFor("cc")).find((x) => x.id === strayId)!.about, undefined);
      const [row] = await reader.evidenceFor("cc", PAGE);
      assert.deepEqual(
        [row!.id, row!.about, row!.source?.run_id, row!.source?.run_key, row!.source?.context],
        [eid, { kind: "concept", name: "Personal", content_hash: v1 }, "1800", "orchestrator", { path: "concept:Personal", version: v1, checkVersion: "pack" }],
      );
      assert.deepEqual(await reader.evidenceFor("cc", { kind: "workflow", name: "Personal" }), [], "a workflow of the same name is another subject");
      let [s] = await reader.statusFor(PAGE);
      assert.deepEqual([s!.status.status, s!.status.unverified, s!.status.latest?.id], ["supported", 0, eid]);
      // The run view lists it with the run's other evidence.
      assert.deepEqual((await reader.evidenceForRuns("orchestrator")).map((x) => [x.id, x.about?.kind]).filter(([id]) => id === eid), [[eid, "concept"]]);

      // A page elsewhere in the tree, or the docs of a child, do not move it…
      await nodes.update(other!.ref_id, { set: { docs: "More terms." } });
      await nodes.update(style!.ref_id, { set: { docs: "No greeting." } });
      assert.equal(await reader.activeVersion(PAGE), v1);
      // …the line a child shows in the page does: what was observed is now about an older page.
      await nodes.update(style!.ref_id, { set: { description: "open this before writing to anyone" } });
      const v2 = await reader.activeVersion(PAGE);
      assert.notEqual(v2, v1);
      [s] = await reader.statusFor(PAGE);
      assert.deepEqual([s!.status.status, s!.status.unverified], ["stale", 1]);
      // So does the page's own text, and a child leaving it.
      await nodes.update(page!.ref_id, { set: { docs: "Be brief. Never apologise." } });
      const v3 = await reader.activeVersion(PAGE);
      await nodes.deleteNode(travel!.ref_id);
      const v4 = await reader.activeVersion(PAGE);
      assert.equal(new Set([v1, v2, v3, v4]).size, 4);
      assert.equal(v4, conceptVersionOf({ name: "Personal", description: "How the person likes things done", docs: "Be brief. Never apologise.", children: [{ name: "Communication Style", description: "open this before writing to anyone" }] }));
    });

    /** Verify passes as the pass writes them: per pass a run, and per
     *  strength one Evidence (a foreach's iterations), observed in the run's
     *  second, ABOUT `about`, sourced to the run with `context`. */
    let second = now - 50_000;
    async function passes(claim: string, check: string, list: Array<{ about: string; strengths: number[]; context?: Record<string, unknown>; run?: string }>): Promise<string[]> {
      const at = list.map(() => ++second);
      const runIds = list.map((p, i) => p.run ?? String(1_789_000_000_000 + at[i]!));
      const runs = await nodes.writeMany(runIds.map((run_id, i) => ({ type: "StrutRun", data: { run_id, workflow_name: "many", run_status: "success", started_at: at[i] } })));
      const made = list.flatMap((p, i) => p.strengths.map((strength, j) => ({ i, strength, id: evidenceId(check, runIds[i]!, `many/each#${j}`) })));
      const ev = await nodes.writeMany(
        made.map((m) => ({ type: "Evidence", data: { id: m.id, name: "a pass", content: `iteration ${m.id}`, evidence_mode: "observed", evidence_status: "collected", observed_at: at[m.i] } })),
        "create",
      );
      await edges.writeMany(
        made.flatMap((m, k) => [
          { edge: "EVIDENCED_BY", source_ref_id: ref[claim]!, target_ref_id: ev[k]!.ref_id, properties: { strength: m.strength } },
          { edge: "PRODUCED_BY", source_ref_id: ev[k]!.ref_id, target_ref_id: ref[check]! },
          { edge: "ABOUT", source_ref_id: ev[k]!.ref_id, target_ref_id: ref[list[m.i]!.about]! },
          { edge: "HAS_SOURCE", source_ref_id: ev[k]!.ref_id, target_ref_id: runs[m.i]!.ref_id, properties: { context: JSON.stringify(list[m.i]!.context ?? { path: "many/each" }) } },
        ]),
      );
      return runIds;
    }

    /** A reader that counts the rows its statements return. */
    function counting(deps: ConstructorParameters<typeof ClaimsReader>[1] = {}) {
      const seen = { rows: 0 };
      const query: GraphBackend["query"] = async (cypher, params) => {
        const rows = await backend.query(cypher, params);
        seen.rows += rows.length;
        return rows;
      };
      return { seen, reader: new ClaimsReader({ namespace: backend.namespace, dialect: backend.dialect, query }, deps) };
    }

    it("a status reads each stream's newest measurement, not the history: the rows read stay the same however many passes", async () => {
      const MANY: SubjectRef = { kind: "step", type: "clip/many" };
      const [step, m1, m2] = await nodes.writeMany([
        { type: "StrutStep", data: { step_type: "clip/many", active_version: V2 } },
        { type: "StrutStepVersion", data: { step_type: "clip/many", content_hash: V1, published_at: now - 100 } },
        { type: "StrutStepVersion", data: { step_type: "clip/many", content_hash: V2, published_at: now - 50 } },
      ]);
      [ref["many"], ref["m1"], ref["m2"]] = [step!.ref_id, m1!.ref_id, m2!.ref_id];
      const [cm] = await nodes.writeMany([{ type: "Claim", data: { id: "cm", name: "every clip is in bounds", claim_text: "every clip is in bounds", belief_valid_from: now } }], "create");
      const [km, kr] = await nodes.writeMany([
        { type: "Check", data: { id: "km", name: "bounds", step_type: "exec", policy: "always" } },
        { type: "Check", data: { id: "kr", name: "rare", step_type: "exec", policy: "manual" } },
      ]);
      [ref["cm"], ref["km"], ref["kr"]] = [cm!.ref_id, km!.ref_id, kr!.ref_id];
      await edges.writeMany([
        { edge: "ABOUT", source_ref_id: ref["cm"]!, target_ref_id: ref["many"]! },
        { edge: "TESTS", source_ref_id: ref["km"]!, target_ref_id: ref["cm"]! },
        { edge: "TESTS", source_ref_id: ref["kr"]!, target_ref_id: ref["cm"]! },
      ]);
      // The rare check measured the active version long ago, then an older
      // one (a rollback since): its newest is about V1, and V2 was measured.
      await passes("cm", "kr", [{ about: "m2", strengths: [1] }, { about: "m1", strengths: [-1] }]);
      await passes("cm", "km", Array.from({ length: 10 }, () => ({ about: "m2", strengths: [1, 1] })));

      const { seen, reader: counted } = counting();
      const before = (await counted.statusFor(MANY))[0]!;
      const rowsBefore = seen.rows;
      assert.deepEqual([before.status.status, before.status.unverified], ["supported", 0]);

      // Thirty more passes, the newest with a failing iteration.
      await passes("cm", "km", [...Array.from({ length: 29 }, () => ({ about: "m2", strengths: [1, 1] })), { about: "m2", strengths: [1, -1] }]);
      seen.rows = 0;
      const [row] = await counted.statusFor(MANY);
      assert.equal(seen.rows, rowsBefore, "the rows read do not grow with the history");
      assert.equal(before.evidence.length, 4, "km's newest pass, kr's newest and its newest on V2");
      assert.deepEqual([row!.status.status, row!.status.unverified, row!.status.latest?.strength, row!.evidence.length], ["refuted", 0, -1, 4]);
      // The same status as over every row the claim has.
      const checks = await reader.checksFor("cm");
      const all = await reader.evidenceFor("cm", MANY);
      assert.equal(all.length, 2 + 40 * 2);
      assert.deepEqual(row!.status, claimStatus({ claim: { id: "cm" }, checks, subject: MANY, evidence: all, activeVersion: V2 }));
      // Once the rare check is retired, its verdicts are not read.
      await nodes.update(ref["kr"]!, { set: { retired_at: now } });
      const [left] = await counted.statusFor(MANY);
      assert.deepEqual([left!.status.status, left!.evidence.every((e) => e.check_id === "km")], ["refuted", true]);
    });

    it("compareFor: each side's status, the verdicts on its current page counted, its newest works — a re-made branch's older run, another branch's and main's own stay apart", async () => {
      const [guide] = await nodes.writeMany([{ type: "Concept", data: { name: "Guide", docs: "Answers are short." } }]);
      const [cg] = await nodes.writeMany([{ type: "Claim", data: { id: "cg", name: "answers are short", claim_text: "answers are short", belief_valid_from: now } }], "create");
      const [kg] = await nodes.writeMany([{ type: "Check", data: { id: "kg", name: "judge", step_type: "subflow", policy: "always" } }]);
      [ref["guide"], ref["cg"], ref["kg"]] = [guide!.ref_id, cg!.ref_id, kg!.ref_id];
      await edges.writeMany([
        { edge: "ABOUT", source_ref_id: ref["cg"]!, target_ref_id: ref["guide"]! },
        { edge: "TESTS", source_ref_id: ref["kg"]!, target_ref_id: ref["cg"]! },
      ]);
      const work = (version: string, strength: number, branch?: string) => ({ about: "guide", strengths: [strength], context: { path: "concept:Guide", version, ...(branch ? { branch } : {}) } });
      const main = await passes("cg", "kg", [work("p0", -1), work("p1", 1), work("p1", -1), work("p1", 1)]);
      const [stale] = await passes("cg", "kg", [work("p2", -1, "try")]);
      const made = Number(stale) + 1;
      const tried = await passes("cg", "kg", [work("p2", 1, "try"), work("p2", 1, "try"), work("p2", -1, "other")]);

      // Main's page reads p1 and the branch's p2; the branch was made after the first trial.
      class Pages extends ClaimsReader {
        override async activeVersion(_subject: SubjectRef, branch?: string): Promise<string | null> {
          return branch ? "p2" : "p1";
        }
      }
      const pages = new Pages(backend, { branches: { get: async (name) => (name === "try" ? { createdAt: new Date(made).toISOString() } : null) } });
      const GUIDE = { kind: "concept" as const, name: "Guide" };
      const [row] = await pages.compareFor(GUIDE, "try", 10);
      assert.deepEqual([row!.main.version, row!.main.status.status, row!.main.supports, row!.main.refutes], ["p1", "supported", 2, 1]);
      assert.deepEqual(row!.main.works.map((e) => e.source?.run_id), [...main].reverse());
      assert.deepEqual([row!.branch.version, row!.branch.status.status, row!.branch.supports, row!.branch.refutes], ["p2", "supported", 2, 0]);
      assert.deepEqual(row!.branch.works.map((e) => e.source?.run_id), [tried[1], tried[0]]);
      assert.equal(outcomeOf(row!.main, row!.branch), "same", "2/3 vs 2/2 is underpowered (two-sided p = 1)");
      // `works` is the newest only.
      const [few] = await pages.compareFor(GUIDE, "try", 2);
      assert.deepEqual(few!.main.works.map((e) => e.source?.run_id), [main[3], main[2]]);
      assert.deepEqual([few!.main.supports, few!.main.refutes], [2, 1], "the counts are every verdict on the page");
      // The status read on the branch agrees.
      assert.equal((await pages.statusFor(GUIDE, { branch: "try" }))[0]!.status.status, "supported");
      assert.equal((await pages.statusFor(GUIDE, { branch: "other" }))[0]!.status.status, "refuted");
    });
  });
}

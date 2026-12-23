/**
 * A journey as a claim's check (plans/journey-claims.md): one play read as
 * the check contract, the rows "run the tests" answers, and the `claim:`
 * lines an app's claims are recorded from. Pure; the graph half is
 * src/graph/journey-claims.test.ts.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { journeyCheckResult, journeyRows, nodeVersion, playedRows } from "./claims.js";
import { journeyClaimLines } from "./files.js";
import type { JourneyResult } from "./result.js";
import { journeyCheckSpec, journeyOfCheck, nodeJourneyCheckSpec } from "../claims-authoring.js";

const played = (over: Partial<JourneyResult> = {}): JourneyResult => ({
  journey: "tabs",
  claim: "A visitor can open each tab",
  layer: "app",
  pass: true,
  notJudged: [],
  cost: 0,
  walkthrough: "/jobs/j-1/files/walkthroughs/002/walkthrough.json",
  ...over,
});

describe("one play as its claim's check", () => {
  it("supports when every step held, with the walkthrough as the locator; a judged one is asserted", () => {
    assert.deepEqual(journeyCheckResult(played()), {
      supports: true,
      content: "Every step held.",
      locator: { url: "/jobs/j-1/files/walkthroughs/002/walkthrough.json", path: "walkthroughs/002/walkthrough.json" },
      cost: 0,
    });
    assert.deepEqual(journeyCheckResult(played({ judged: 2, cost: 0.03, walkthrough: "/artifacts/r-9/walkthroughs/001/walkthrough.json" })), {
      supports: true,
      content: "Every step held.",
      locator: { url: "/artifacts/r-9/walkthroughs/001/walkthrough.json", path: "walkthroughs/001/walkthrough.json" },
      asserted: true,
      cost: 0.03,
    });
    const free = journeyCheckResult(played({ notJudged: [4] }));
    assert.ok("supports" in free && free.content === "Every step held. 1 judge step not judged (free mode).");
  });

  it("refutes with the step where it stopped", () => {
    const r = journeyCheckResult(played({ pass: false, failed: { step: 3, verb: "expect", expected: "Mini lab", seen: "a blank page" } }));
    assert.ok("supports" in r);
    assert.deepEqual([r.supports, r.content], [false, "Stopped at step 3 (expect): expected Mini lab; saw a blank page."]);
  });

  it("says nothing about the app when it never reached it: step 0, or free mode with no recorded answer", () => {
    assert.deepEqual(journeyCheckResult(played({ pass: false, failed: { step: 0, verb: "live-data", expected: "…", seen: "book/ledger writes /data/ledger.jsonl" } })), {
      notEvaluated: "not played (live-data): book/ledger writes /data/ledger.jsonl",
      cost: 0,
    });
    const r = journeyCheckResult(played({ pass: false, failed: { step: 2, verb: "expect", expected: "x", seen: "y" }, needsFullRun: ["wf/summarize#1"] }));
    assert.ok("notEvaluated" in r && r.notEvaluated.startsWith("free mode has no recorded answer for wf/summarize#1"));
    assert.ok("supports" in journeyCheckResult(played({ needsFullRun: ["wf/x#1"] })), "a play that passed anyway still supports it");
  });
});

describe("the rows of an app's claims", () => {
  it("one per journey, from the ledger: its status, newest verdict, walkthrough, and what this pass did", () => {
    const rows = journeyRows([
      {
        id: "c2",
        text: "A visitor can sign up",
        status: "refuted",
        assertedOnly: false,
        unverified: 0,
        latest: { content: "Stopped at step 3 (tap)…", observed_at: 1_700_000_000, locator: { url: "/jobs/j/files/w/walkthrough.json" } },
        checks: [{ id: "k2", name: "signup", lastVerify: { ran: true } }],
      },
      { id: "c1", text: "A visitor can open each tab", status: "stale", assertedOnly: true, unverified: 1, checks: [{ id: "k1", name: "tabs", lastVerify: { skipped: "cannot-launch", reason: "not played (setup): no browser" } }] },
    ]);
    assert.deepEqual(rows, [
      { journey: "signup", claim: "A visitor can sign up", id: "c2", status: "refuted", verdict: "Stopped at step 3 (tap)…", walkthrough: "/jobs/j/files/w/walkthrough.json", at: "2023-11-14T22:13:20.000Z", played: true },
      { journey: "tabs", claim: "A visitor can open each tab", id: "c1", status: "stale", asserted: true, notPlayed: "not played (setup): no browser" },
    ]);
  });

  it("where nothing is recorded, a play's own verdict is the status", () => {
    const rows = playedRows([played(), played({ journey: "signup", pass: false, failed: { step: 0, verb: "setup", expected: "", seen: "no browser" } })], "2026-12-04T00:00:00.000Z");
    assert.deepEqual(rows.map((r) => [r.journey, r.status, r.played, r.notPlayed]), [["tabs", "supported", true, undefined], ["signup", "unknown", undefined, "not played (setup): no browser"]]);
  });
});

describe("an app's claims, recorded from its journeys", () => {
  it("each file's `claim:` line, by name; a file without one, or not YAML, has none", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-journey-lines-"));
    try {
      await mkdir(join(dir, "journeys", "fixtures"), { recursive: true });
      await writeFile(join(dir, "journeys", "tabs.yaml"), "claim: A visitor can open each tab\nsteps: []\n");
      await writeFile(join(dir, "journeys", "draft.yml"), "steps: []\n");
      await writeFile(join(dir, "journeys", "broken.yaml"), "claim: [unclosed\n");
      await writeFile(join(dir, "journeys", "personas.yaml"), "helper: { actor: a }\n");
      assert.deepEqual(await journeyClaimLines(dir), [{ journey: "tabs", claim: "A visitor can open each tab" }]);
      assert.deepEqual(await journeyClaimLines(join(dir, "none")), []);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("the claim's one check plays its journey on the version under check, when someone asks", () => {
    const spec = journeyCheckSpec("glimmer", "tabs");
    assert.deepEqual(spec, { name: "tabs", type: "app/journey", config: { app: "glimmer", journey: "tabs", version: "{{ input.version }}", mode: "{{ input.mode }}" }, policy: "manual" });
    assert.equal(journeyOfCheck({ name: "tabs", step_type: "app/journey", step_config: JSON.stringify(spec.config) }), "tabs");
    assert.equal(journeyOfCheck({ name: "tabs", step_type: "exec", step_config: JSON.stringify(spec.config) }), undefined);
  });

  it("a node's journey check is external, named by its journey, played when the package plays them; its version is the commits in any order", () => {
    const spec = nodeJourneyCheckSpec("sign-in");
    assert.deepEqual([spec.name, spec.type, spec.config, spec.policy], ["sign-in", undefined, undefined, "manual"]);
    assert.match(spec.description!, /sign-in/);
    assert.equal(journeyOfCheck({ name: "sign-in", description: spec.description }), "sign-in");
    // An external check another door wrote on the node (node/add-claim) is no journey's.
    assert.equal(journeyOfCheck({ name: "sign-in" }), undefined);
    assert.equal(journeyOfCheck({ name: "sign-in", description: "A person signs off on the release" }), undefined);
    assert.equal(nodeVersion({ app: "a1", api: "b2" }), nodeVersion({ api: "b2", app: "a1" }));
    assert.notEqual(nodeVersion({ app: "a1", api: "b2" }), nodeVersion({ app: "a2", api: "b2" }));
    assert.match(nodeVersion(undefined), /^[0-9a-f]{16}$/);
  });
});

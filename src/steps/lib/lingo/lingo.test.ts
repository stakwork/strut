import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { StepContext } from "../../../core.js";
import { heardOnly } from "../../../audio/lingo.js";
import type { GraphBackend } from "../../../graph/backend.js";
import { mergeNodes } from "../../../graph/merge.js";
import { seedStrutDomain } from "../../../graph/schema-seed.js";
import { graphView } from "../../../graph/scope.js";
import { MISHEARING_TYPE } from "../../../graph/seed-types.js";
import { seedConceptSchema, testBackends } from "../../../graph/test-util.js";
import { createRegistry } from "../../registry.js";
import add from "../dictation/add.js";
import { LINGO_CACHE_TTL_MS, graphLingoMatcher, invalidateLingoCache } from "../dictation/_graph.js";
import { readLexicon } from "../dictation/_shared.js";
import enable from "../dictation/enable.js";
import remove from "../dictation/remove.js";
import undo from "../dictation/undo.js";
import lexiconStep from "../memory/lexicon.js";
import correct from "./correct.js";
import save from "./save.js";

// lingo/correct: this server's vocabulary applied to lines of text with no
// model, one-word pairs included. The same cases on a Ladybug file and on Neo4j.

type Step = { input: { parse(v: unknown): unknown }; run: (cfg: any, ctx: any) => Promise<any> };
const run = (step: Step, cfg: Record<string, unknown>, ctx: unknown): Promise<any> => step.run(step.input.parse(cfg), ctx);
const ctxOf = (services: object, actor?: string) =>
  ({ runId: "r-1", path: "t/s", workflow: "t", scope: {}, input: undefined, emit: async () => {}, services, ...(actor ? { actor } : {}) }) as unknown as StepContext;
const texts = (out: { lines: Array<{ text?: string | null }> }) => out.lines.map((l) => l.text);

it("lingo/correct is a read step and lingo/save is a write step strut's registry finds", async () => {
  const reg = await createRegistry([]);
  assert.equal(reg["lingo/correct"]?.effect, "read");
  assert.equal(reg["lingo/save"]?.effect, "write");
});

for (const tb of testBackends()) {
  describe(`lingo/correct (${tb.name})`, { skip: tb.skip }, () => {
    let b: GraphBackend;
    let ctx: StepContext;
    const correctLines = (lines: unknown[]) => run(correct, { lines }, ctx);

    before(async () => {
      b = await tb.open();
      if (b.kind === "neo4j") {
        await tb.wipe(b);
        await seedStrutDomain(b);
      }
      await seedConceptSchema(b);
      ctx = ctxOf({ graph: b });
    });
    after(async () => {
      await tb.close(b);
    });
    beforeEach(async () => {
      await tb.clear(b);
    });

    /** Stadeum heard as "stadium" (one word), Stakwork as "stack work", and Stak as "stack". */
    const vocabulary = async () => {
      await run(add, { heard: "stadium", written: "Stadeum" }, ctx);
      await run(add, { heard: "stack work", written: "Stakwork" }, ctx);
      await run(add, { heard: "stack", written: "Stak" }, ctx);
    };

    it("replaces a one-word and a multi-word pair, whatever the case, and lists the words", async () => {
      await vocabulary();
      const out = await correctLines([
        { text: "We moved the service onto stadium." },
        { text: "Stadium handles the rollbacks; ask the Stack Work team." },
      ]);
      assert.deepEqual(texts(out), ["We moved the service onto Stadeum.", "Stadeum handles the rollbacks; ask the Stakwork team."]);
      assert.deepEqual(out.changes, [
        { line: 0, heard: "stadium", written: "Stadeum", at: 26 },
        { line: 1, heard: "Stadium", written: "Stadeum", at: 0 },
        { line: 1, heard: "Stack Work", written: "Stakwork", at: "Stadium handles the rollbacks; ask the ".length },
      ]);
      assert.deepEqual(out.words, ["Stadeum", "Stak", "Stakwork"]);
    });

    it("leaves a pair inside a longer word, across punctuation, or already written right", async () => {
      await vocabulary();
      const lines = [
        { text: "Two new stadiums and a haystack." },
        { text: "Put it on the stack. Work on it later." },
        { text: "Stakwork and Stadeum are already right." },
      ];
      const out = await correctLines(lines);
      assert.deepEqual(texts(out), ["Two new stadiums and a haystack.", "Put it on the Stak. Work on it later.", "Stakwork and Stadeum are already right."]);
      assert.deepEqual(out.changes.map((c: any) => [c.line, c.heard, c.written]), [[1, "stack", "Stak"]]);
    });

    it("between overlapping pairs, the longest wins", async () => {
      await vocabulary();
      const out = await correctLines([{ text: "the stack work team keeps a stack of notes" }]);
      assert.equal(out.lines[0].text, "the Stakwork team keeps a Stak of notes");
    });

    it("writes a pair's own form: another name of its word", async () => {
      await b.nodes.write({ type: "Lingo", data: { name: "Stakwork", alt_names: ["SW"] } });
      await run(add, { heard: "ess double you", written: "SW" }, ctx);
      const out = await correctLines([{ text: "ask ess double you about it" }]);
      assert.equal(out.lines[0].text, "ask SW about it");
    });

    it("leaves out a word turned off", async () => {
      await vocabulary();
      const stadeum = (await run(lexiconStep, {}, ctx)).entities.find((e: any) => e.name === "Stadeum");
      await run(enable, { ref_id: stadeum.ref_id, on: false }, ctx);
      const out = await correctLines([{ text: "onto stadium with the stack work team" }]);
      assert.equal(out.lines[0].text, "onto stadium with the Stakwork team");
      assert.deepEqual(out.words, ["Stak", "Stakwork"]);
    });

    it("passes every other field through, marks only lines it changed, and keeps a `heard` already there", async () => {
      await vocabulary();
      const lines = [
        { n: 1, speaker: "Ann", at: "00:01", text: "onto stadium" },
        { n: 2, speaker: "Bo", text: "nothing to change" },
        { n: 3, text: "the stack work team", heard: "the stack work team." },
        { n: 4, speaker: "Cy" },
        { n: 5, text: null },
      ];
      const out = await correctLines(lines);
      assert.deepEqual(out.lines, [
        { n: 1, speaker: "Ann", at: "00:01", text: "onto Stadeum", heard: "onto stadium" },
        { n: 2, speaker: "Bo", text: "nothing to change" },
        { n: 3, text: "the Stakwork team", heard: "the stack work team." },
        { n: 4, speaker: "Cy" },
        { n: 5, text: null },
      ]);
    });

    it("an empty vocabulary, or no graph: the lines as they came", async () => {
      const lines = [{ n: 1, text: "onto stadium with the stack work team" }];
      assert.deepEqual(await correctLines(lines), { lines, changes: [], words: [] });
      await vocabulary();
      assert.deepEqual(await run(correct, { lines }, ctxOf({})), { lines, changes: [], words: [] });
    });

    it("leaves heardOnly as it was: one-word pairs only when the caller asks", async () => {
      await vocabulary();
      const text = "onto stadium with the stack work team";
      assert.equal(heardOnly(text, await readLexicon(ctx)).text, "onto stadium with the Stakwork team", "dictation's default: two words or more");
      assert.equal((await correctLines([{ text }])).lines[0].text, "onto Stadeum with the Stakwork team");
    });

    it("skips fenced code blocks, inline code, URLs, and slash-separated paths", async () => {
      await vocabulary();
      const text = "Check stadium, `stadium`, https://stadium.example.com/stack, /stadium, and:\n```\nstack work\n```\nthen stack work.";
      const out = await correctLines([{ text }]);
      assert.equal(
        out.lines[0].text,
        "Check Stadeum, `stadium`, https://stadium.example.com/stack, /stadium, and:\n```\nstack work\n```\nthen Stakwork.",
      );
      assert.deepEqual(out.changes.map((c: any) => [c.heard, c.written]), [
        ["stadium", "Stadeum"],
        ["stack work", "Stakwork"],
      ]);
    });

    it("appends inline autocorrection footnotes when footnote: true while keeping plain replacement by default", async () => {
      await vocabulary();
      const line = "make sure we save that data in stadium";

      // Default (omitted) and explicit footnote: false keep plain replacement.
      const plainDefault = await correctLines([{ text: line }]);
      assert.equal(plainDefault.lines[0].text, "make sure we save that data in Stadeum");
      const plainFalse = await run(correct, { lines: [{ text: line }], footnote: false }, ctx);
      assert.equal(plainFalse.lines[0].text, "make sure we save that data in Stadeum");

      // footnote: true appends the inline footnote while keeping `changes` and `heard` unchanged.
      const footnoted = await run(
        correct,
        {
          footnote: true,
          lines: [
            { text: line },
            { text: "Ask Stack Work about stadium, not `stadium` or https://stadium.example.com." },
            { text: "No replacements here." },
          ],
        },
        ctx,
      );
      assert.deepEqual(texts(footnoted), [
        "make sure we save that data in Stadeum (autocorrection, user originally typed: stadium)",
        "Ask Stakwork (autocorrection, user originally typed: Stack Work) about Stadeum (autocorrection, user originally typed: stadium), not `stadium` or https://stadium.example.com.",
        "No replacements here.",
      ]);
      assert.equal(footnoted.lines[0].heard, line);
      assert.equal(footnoted.lines[2].heard, undefined);
      assert.deepEqual(footnoted.changes, [
        { line: 0, heard: "stadium", written: "Stadeum", at: "make sure we save that data in ".length },
        { line: 1, heard: "Stack Work", written: "Stakwork", at: 4 },
        { line: 1, heard: "stadium", written: "Stadeum", at: "Ask Stack Work about ".length },
      ]);
    });

    it("caches the compiled matcher in memory and skips graph queries on cache hits", async () => {
      await vocabulary();
      invalidateLingoCache(b);
      let queries = 0;
      const counting: GraphBackend = {
        ...b,
        query: (...args) => {
          queries++;
          return b.query(...args);
        },
      };

      const first = await graphLingoMatcher(counting);
      assert.ok(queries > 0, "cold load queries the graph");
      const afterFirst = queries;

      const second = await graphLingoMatcher(counting);
      assert.equal(queries, afterFirst, "warm hit issues zero graph queries");
      assert.equal(second.matcher, first.matcher, "returns the same compiled matcher instance");

      // Unrelated Concept write must not evict the Lingo cache.
      await b.nodes.write({ type: "Concept", data: { name: "Unrelated Page", description: "not an entity" } });
      const third = await graphLingoMatcher(counting);
      assert.equal(queries, afterFirst, "non-entity write keeps the cache warm");
      assert.equal(third.matcher, first.matcher);
    });

    it("invalidates automatically on dictation/add, dictation/remove, dictation/enable, and direct NodeWriter edits", async () => {
      await vocabulary();
      assert.equal((await correctLines([{ text: "onto stadium" }])).lines[0].text, "onto Stadeum");

      // dictation/add invalidates immediately
      await run(add, { heard: "stret", written: "Strut" }, ctx);
      assert.equal((await correctLines([{ text: "use stret" }])).lines[0].text, "use Strut");

      // Direct NodeWriter update (Knowledge app / Infinite Canvas renaming a Lingo node)
      const lex1 = await run(lexiconStep, {}, ctx);
      const strut = lex1.entities.find((e: any) => e.name === "Strut");
      await b.nodes.update(strut.ref_id, { set: { name: "Strut Engine" } });
      assert.equal((await correctLines([{ text: "use stret" }])).lines[0].text, "use Strut Engine");

      // dictation/enable (dictation_off) invalidates immediately
      await run(enable, { ref_id: strut.ref_id, on: false }, ctx);
      assert.equal((await correctLines([{ text: "use stret" }])).lines[0].text, "use stret");
      await run(enable, { ref_id: strut.ref_id, on: true }, ctx);
      assert.equal((await correctLines([{ text: "use stret" }])).lines[0].text, "use Strut Engine");

      // Direct NodeWriter deleteNode of a Mishearing invalidates immediately
      const mishearingId = strut.heard[0].ref_id;
      await b.nodes.deleteNode(mishearingId);
      assert.equal((await correctLines([{ text: "use stret" }])).lines[0].text, "use stret");

      // On Ladybug, restoreNode brings it back and invalidates immediately
      if (b.kind === "ladybug") {
        await b.nodes.restoreNode(mishearingId);
        assert.equal((await correctLines([{ text: "use stret" }])).lines[0].text, "use Strut Engine");
      }

      // dictation/remove invalidates immediately
      const stadeum = lex1.entities.find((e: any) => e.name === "Stadeum");
      await run(remove, { ref_id: stadeum.heard[0].ref_id }, ctx);
      assert.equal((await correctLines([{ text: "onto stadium" }])).lines[0].text, "onto stadium");
    });

    it("refreshes after the 60-second safety TTL expires", async () => {
      await vocabulary();
      let now = 1_000_000;
      const first = await graphLingoMatcher(b, { now: () => now });
      const second = await graphLingoMatcher(b, { now: () => now + LINGO_CACHE_TTL_MS - 1 });
      assert.equal(second.matcher, first.matcher, "still cached before TTL");

      const third = await graphLingoMatcher(b, { now: () => now + LINGO_CACHE_TTL_MS });
      assert.notEqual(third.matcher, first.matcher, "reloaded after TTL expiry");
    });

    it("isolates namespaces and keeps another namespace's cache warm on writes", async () => {
      await vocabulary();
      const otherNs = "lingo_other_ns";
      if (b.kind === "neo4j") {
        // Register the other namespace on Neo4j so NodeWriter can write to it.
        await b.query(`MERGE (:Namespace {name: $ns})`, { ns: otherNs });
      }
      const otherLingo = await b.nodes.write({ type: "Lingo", data: { name: "SecretWord" } }, "create", { namespace: otherNs });
      await b.nodes.write(
        { type: MISHEARING_TYPE, data: { entity_ref_id: otherLingo.ref_id, value: "seekrit" } },
        "create",
        { namespace: otherNs },
      );

      // Default namespace must not see otherNs's mishearing.
      const defaultOut = await correctLines([{ text: "onto stadium and seekrit" }]);
      assert.equal(defaultOut.lines[0].text, "onto Stadeum and seekrit");
      assert.ok(!defaultOut.words.includes("SecretWord"));

      // Scoped view reading only otherNs sees otherNs's mishearing and not default's.
      const scopedOther = graphView(b, { jobs: { namespaces: [otherNs] } }, "jobs");
      const otherOut = await run(correct, { lines: [{ text: "onto stadium and seekrit" }] }, ctxOf({ graph: scopedOther }));
      assert.equal(otherOut.lines[0].text, "onto stadium and SecretWord");
      assert.deepEqual(otherOut.words, ["SecretWord"]);

      // Mutating otherNs does not evict default namespace's cached matcher.
      const cachedDefault = await graphLingoMatcher(b);
      await b.nodes.write({ type: "Lingo", data: { name: "OtherTerm" } }, "create", { namespace: otherNs });
      const afterOtherWrite = await graphLingoMatcher(b);
      assert.equal(afterOtherWrite.matcher, cachedDefault.matcher);
    });

    if (tb.kind === "ladybug") {
      it("invalidates on Ladybug merge and follows the kept entity's name", async () => {
        const dup = await b.nodes.write({ type: "Lingo", data: { name: "Stadeum Old" } });
        const kept = await b.nodes.write({ type: "Lingo", data: { name: "Stadeum" } });
        await b.nodes.write({ type: MISHEARING_TYPE, data: { entity_ref_id: dup.ref_id, value: "stadium" } });

        // Warm cache before merge.
        assert.equal((await correctLines([{ text: "onto stadium" }])).lines[0].text, "onto Stadeum Old");

        await mergeNodes(b, { keep: kept.ref_id, duplicate: dup.ref_id });
        assert.equal((await correctLines([{ text: "onto stadium" }])).lines[0].text, "onto Stadeum");
      });
    }

    it("lingo/save creates a Lingo node with created_by, timestamps, origin metadata, and immediately invalidates cachedLingoMatcher", async () => {
      await vocabulary();
      // Prime the cache before saving.
      const before = await graphLingoMatcher(b);
      assert.ok(!before.words.includes("Zorbex"));

      const userCtx = ctxOf({ graph: b }, "alice@example.com");
      const saved = await run(
        save,
        {
          name: "Zorbex",
          description: "Internal deployment controller",
          source: "jamie-chat",
          conversationId: "alice/conv-1",
          runId: "run-42",
          quote: "Deploy it to Zorbex please",
        },
        userCtx,
      );
      assert.equal(saved.created, true);
      assert.equal(saved.name, "Zorbex");
      assert.equal(saved.description, "Internal deployment controller");
      assert.ok(saved.ref_id);

      // Verify stored properties directly on the graph node (including created_by & timestamps).
      const d = b.dialect;
      const createdCol = d.kind === "neo4j" ? "n.date_added_to_graph" : "n.created_at";
      const rows = await b.query(
        `MATCH ${d.node("n", "Lingo")} WHERE n.ref_id = $id
         RETURN n.name AS name, n.description AS description, n.created_by AS created_by,
                ${createdCol} AS created_at, n.updated_at AS updated_at,
                n.source AS source, n.source_conversation_id AS source_conversation_id,
                n.source_run_id AS source_run_id, n.source_quote AS source_quote`,
        { id: saved.ref_id },
      );
      assert.equal(rows.length, 1);
      const row = rows[0]!;
      assert.equal(row["name"], "Zorbex");
      assert.equal(row["description"], "Internal deployment controller");
      assert.equal(row["created_by"], "alice@example.com");
      assert.ok(Number(row["created_at"]) > 0, "created_at is stamped");
      assert.ok(Number(row["updated_at"]) > 0, "updated_at is stamped");
      assert.equal(row["source"], "jamie-chat");
      assert.equal(row["source_conversation_id"], "alice/conv-1");
      assert.equal(row["source_run_id"], "run-42");
      assert.equal(row["source_quote"], "Deploy it to Zorbex please");

      // Cache must be invalidated immediately (no waiting for 60s TTL).
      const after = await graphLingoMatcher(b);
      assert.notEqual(after.matcher, before.matcher);
      assert.ok(after.words.includes("Zorbex"));
    });

    it("lingo/save updates an existing live Lingo node case-insensitively and only fills absent origin fields", async () => {
      const userCtx = ctxOf({ graph: b }, "alice@example.com");
      const first = await run(
        save,
        {
          name: "Peel",
          description: "Mobile client",
          source: "jamie-chat",
          conversationId: "alice/c1",
        },
        userCtx,
      );
      assert.equal(first.created, true);

      const second = await run(
        save,
        {
          name: "peel",
          description: "Active mobile client for Stadeum",
          source: "knowledge",
          conversationId: "bob/c2",
          runId: "run-99",
          quote: "Check Peel on Android",
        },
        ctxOf({ graph: b }, "bob@example.com"),
      );
      assert.equal(second.created, false);
      assert.equal(second.ref_id, first.ref_id);
      assert.equal(second.name, "Peel");
      assert.equal(second.description, "Active mobile client for Stadeum");

      const d = b.dialect;
      const rows = await b.query(
        `MATCH ${d.node("n", "Lingo")} WHERE n.ref_id = $id
         RETURN n.description AS description, n.created_by AS created_by,
                n.source AS source, n.source_conversation_id AS source_conversation_id,
                n.source_run_id AS source_run_id, n.source_quote AS source_quote`,
        { id: first.ref_id },
      );
      assert.equal(rows.length, 1);
      const row = rows[0]!;
      assert.equal(row["description"], "Active mobile client for Stadeum");
      assert.equal(row["created_by"], "alice@example.com", "original creator preserved");
      assert.equal(row["source"], "jamie-chat", "existing source preserved");
      assert.equal(row["source_conversation_id"], "alice/c1", "existing conversationId preserved");
      assert.equal(row["source_run_id"], "run-99", "absent runId filled in");
      assert.equal(row["source_quote"], "Check Peel on Android", "absent quote filled in");
    });

    it("leaves dictation's created_by: 'dictation' and dictation/undo intact", async () => {
      await run(add, { heard: "stadium", written: "Stadeum" }, ctx);
      const d = b.dialect;
      const rows = await b.query(
        `MATCH ${d.node("n", "Lingo")} WHERE ${d.live("n")} AND n.name = 'Stadeum' RETURN n.ref_id AS ref_id, n.created_by AS created_by`,
      );
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!["created_by"], "dictation");
      await run(undo, { undo: [String(rows[0]!["ref_id"])] }, ctx);
      const afterUndo = await b.query(
        `MATCH ${d.node("n", "Lingo")} WHERE ${d.live("n")} AND n.name = 'Stadeum' RETURN n.ref_id AS ref_id`,
      );
      assert.equal(afterUndo.length, 0);
    });
  });
}

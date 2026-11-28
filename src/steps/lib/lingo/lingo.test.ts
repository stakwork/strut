import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { StepContext } from "../../../core.js";
import { heardOnly } from "../../../audio/lingo.js";
import type { GraphBackend } from "../../../graph/backend.js";
import { seedStrutDomain } from "../../../graph/schema-seed.js";
import { testBackends } from "../../../graph/test-util.js";
import { createRegistry } from "../../registry.js";
import add from "../dictation/add.js";
import { readLexicon } from "../dictation/_shared.js";
import enable from "../dictation/enable.js";
import lexiconStep from "../memory/lexicon.js";
import correct from "./correct.js";

// lingo/correct: this server's vocabulary applied to lines of text with no
// model, one-word pairs included. The same cases on a Ladybug file and on Neo4j.

type Step = { input: { parse(v: unknown): unknown }; run: (cfg: any, ctx: any) => Promise<any> };
const run = (step: Step, cfg: Record<string, unknown>, ctx: unknown): Promise<any> => step.run(step.input.parse(cfg), ctx);
const ctxOf = (services: object) =>
  ({ runId: "r-1", path: "t/s", workflow: "t", scope: {}, input: undefined, emit: async () => {}, services }) as unknown as StepContext;
const texts = (out: { lines: Array<{ text?: string | null }> }) => out.lines.map((l) => l.text);

it("lingo/correct is a read step strut's registry finds", async () => {
  const reg = await createRegistry([]);
  assert.equal(reg["lingo/correct"]?.effect, "read");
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
  });
}

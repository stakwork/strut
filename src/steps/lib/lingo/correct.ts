import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { applyEdits, learnedEdits, type Lexicon } from "../../../audio/lingo.js";
import { readLexicon } from "../dictation/_shared.js";

const Line = z.object({ text: z.string().nullish().describe("What was said or written; a line with none is left as it is.") }).passthrough();

export default defineStep({
  type: "lingo/correct",
  description:
    "Corrects the team's own words in lines of text with this server's vocabulary (the words dictation keeps: dictation/add, memory/lexicon), " +
    "with no model: each taught mishearing (\"stack work\", \"stadium\") becomes how its word is written (Stakwork, Stadeum) — whole words, " +
    "case aside, one word or more, the longest first, never overlapping, never across punctuation. A word turned off with dictation/enable " +
    "is left out. Returns the lines with `text` corrected and the text as it came in `heard` on each line changed (one already there is " +
    "kept), every other field as it came; `changes` [{ line (its place in `lines`), heard, written, at }]; and `words`, the vocabulary's " +
    "words, for a prompt to spell them exactly. No vocabulary, or a server with no graph: the lines as they came.",
  effect: "read",
  input: z.object({
    lines: z.array(Line).describe("The lines: [{ text, ... }]. Every other field passes through."),
  }),
  output: z.object({
    lines: z.array(Line),
    changes: z.array(z.object({ line: z.number().int(), heard: z.string(), written: z.string(), at: z.number().int() })),
    words: z.array(z.string()).describe("The vocabulary's words, by name."),
  }),
  async run(cfg, ctx?: StepContext<StrutCapabilities>) {
    // A server with no graph keeps no vocabulary (as /audio/transcribe): never
    // a Neo4j opened from env, a connection attempt per run.
    const lexicon: Lexicon = ctx?.services?.graph ? await readLexicon(ctx) : { entries: [], undone: [] };
    const words = [...new Set(lexicon.entries.filter((e) => !e.dictationOff && (e.type === lexicon.lingoType || e.heard.length > 0)).map((e) => e.name))];
    const changes: Array<{ line: number; heard: string; written: string; at: number }> = [];
    const lines = cfg.lines.map((l, line) => {
      const text = l.text ?? "";
      const edits = text ? learnedEdits(text, lexicon, { oneWord: true }) : [];
      if (!edits.length) return l;
      for (const e of edits) changes.push({ line, heard: e.from, written: e.to, at: e.at });
      return { ...l, text: applyEdits(text, edits, false), heard: typeof l["heard"] === "string" ? l["heard"] : text };
    });
    return { lines, changes, words };
  },
});

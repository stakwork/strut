import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { applyEdits, footnoteEdits } from "../../../audio/lingo.js";
import { cachedLingoMatcher } from "../dictation/_graph.js";

const Line = z.object({ text: z.string().nullish().describe("What was said or written; a line with none is left as it is.") }).passthrough();

export default defineStep({
  type: "lingo/correct",
  description:
    "Corrects the team's own words in lines of text with this server's vocabulary (the words dictation keeps: dictation/add, memory/lexicon), " +
    "with no model: each taught mishearing (\"stack work\", \"stadium\") becomes how its word is written (Stakwork, Stadeum) — whole words, " +
    "case aside, one word or more, the longest first, never overlapping, never across punctuation, skipping fenced code blocks, inline code, " +
    "URLs, and slash-separated paths. A word turned off with dictation/enable " +
    "is left out. When `footnote: true`, each replacement renders as `<written> (autocorrection, user originally typed: <heard>)`; " +
    "plain replacement (no footnotes) is the default. Returns the lines with `text` corrected and the text as it came in `heard` on each line changed (one already there is " +
    "kept), every other field as it came; `changes` [{ line (its place in `lines`), heard, written, at }]; and `words`, the vocabulary's " +
    "words, for a prompt to spell them exactly. No vocabulary, or a server with no graph: the lines as they came.",
  effect: "read",
  input: z.object({
    lines: z.array(Line).describe("The lines: [{ text, ... }]. Every other field passes through."),
    footnote: z
      .boolean()
      .optional()
      .describe("When true, append an inline autocorrection footnote showing what the user originally typed (default false)."),
  }),
  output: z.object({
    lines: z.array(Line),
    changes: z.array(z.object({ line: z.number().int(), heard: z.string(), written: z.string(), at: z.number().int() })),
    words: z.array(z.string()).describe("The vocabulary's words, by name."),
  }),
  async run(cfg, ctx?: StepContext<StrutCapabilities>) {
    // A server with no graph keeps no vocabulary (as /audio/transcribe): never
    // a Neo4j opened from env, a connection attempt per run.
    if (!ctx?.services?.graph) return { lines: cfg.lines, changes: [], words: [] };
    const { matcher, words } = await cachedLingoMatcher(ctx);
    const changes: Array<{ line: number; heard: string; written: string; at: number }> = [];
    const lines = cfg.lines.map((l, line) => {
      const text = l.text ?? "";
      const edits = text ? matcher.match(text, { oneWord: true, skipCodeAndUrls: true }) : [];
      if (!edits.length) return l;
      for (const e of edits) changes.push({ line, heard: e.from, written: e.to, at: e.at });
      const applied = cfg.footnote ? footnoteEdits(edits) : edits;
      return { ...l, text: applyEdits(text, applied, false), heard: typeof l["heard"] === "string" ? l["heard"] : text };
    });
    return { lines, changes, words };
  },
});

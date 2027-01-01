/**
 * DATASET BUILDS (plans/datasets-and-training.md item 5): a trial's samples
 * whose checks all passed, as training conversations, built from the model
 * calls its samples kept (src/model-calls.ts). The pure part; the trials
 * capability reads the record, the calls and the turns (`trials.dataset`,
 * src/trials.ts) and writes the file.
 *
 * - Only a sample every check of which held is kept.
 * - Where the case's person had to answer, only what the work did after
 *   their last message is trained: the approach they turned down never is.
 * - Whole samples are held out (`split: "test"`), never a piece of one.
 * - Secrets are masked: the deployment's values and the shapes of common
 *   tokens, in every message.
 *
 * Nothing here names a kind of task: which arms and cases are in are the
 * caller's.
 */
import { createHash } from "node:crypto";
import type { ChatMessage, RecordedLoop, ToolSpec } from "./model-calls.js";

/** One conversation, a line of the dataset's file: the OpenAI chat format
 *  (the system prompt, the tools as functions, the messages), each assistant
 *  message marked `trainable` or not and carrying its reasoning as
 *  `reasoning_content` where the model gave any, and where it came from. `sample` (the
 *  sample's run) is what a trainer holds whole samples out by. */
export interface DatasetLine {
  sample: string;
  case: string;
  arm: string;
  split: "train" | "test";
  /** The run the loop was in, its step, and the model that answered. */
  run: string;
  step: string;
  model: string;
  system: string;
  tools: ToolSpec[];
  messages: Array<ChatMessage & { trainable?: boolean }>;
}

/** A sample that passed, with what it kept. */
export interface DatasetSample {
  run: string;
  case: string;
  arm: string;
  /** When the case's person last answered: the start of the turn their last
   *  message began, epoch ms. Absent: nobody had to. */
  answeredAt?: number;
  loops: RecordedLoop[];
}

/** What a build holds, kept on the trial (`TrialRecord.dataset`). */
export interface DatasetInfo {
  at: string;
  by?: string;
  /** The arms and cases it took (absent: every case), and how many samples it held out. */
  arms: string[];
  cases?: string[];
  holdOut: number;
  /** Samples kept, of them held out; conversations; assistant messages trained; the file's size. */
  samples: number;
  heldOut: number;
  conversations: number;
  trained: number;
  bytes: number;
  /** Samples left out: a check failed, no check judged it, it did not end done, it kept no calls. */
  left: { failed: number; unjudged: number; unended: number; unrecorded: number };
}

/** Whether a kept record is a loop this build can read. */
export function isLoop(v: unknown): v is RecordedLoop {
  const l = v as Partial<RecordedLoop> | null;
  return !!l && typeof l === "object" && Array.isArray(l.messages) && typeof l.from === "number" && typeof l.at === "number";
}

/**
 * Pure: a sample's conversations. Each loop of its work, oldest first, but a
 * loop that began before the person's last message (`answeredAt`): that was
 * work they answered, and what came after is the work to learn. In each, the
 * assistant messages from the loop's own on (`from`) are trained, those it
 * was handed (a session's earlier turns) are not. A loop with nothing to
 * train is left out.
 */
export function conversationsOf(s: DatasetSample, split: "train" | "test", scrub: (text: string) => string = (t) => t): DatasetLine[] {
  const out: DatasetLine[] = [];
  for (const loop of [...s.loops].sort((a, b) => a.at - b.at)) {
    if (s.answeredAt !== undefined && loop.at < s.answeredAt) continue;
    const messages: DatasetLine["messages"] = loop.messages.map((m, i) => (m.role === "assistant" ? { ...m, trainable: i >= loop.from } : { ...m }));
    if (!messages.some((m) => m.trainable)) continue;
    out.push(
      scrubbed(
        { sample: s.run, case: s.case, arm: s.arm, split, run: loop.run, step: loop.step, model: loop.model, system: loop.system, tools: loop.tools ?? [], messages },
        scrub,
      ),
    );
  }
  return out;
}

/** Every string a line carries that came from the work, masked. */
function scrubbed(line: DatasetLine, scrub: (text: string) => string): DatasetLine {
  const messages = line.messages.map((m) => {
    const content = scrub(m.content);
    if (m.role !== "assistant") return { ...m, content };
    return {
      ...m,
      content,
      ...(m.reasoning_content !== undefined ? { reasoning_content: scrub(m.reasoning_content) } : {}),
      ...(m.tool_calls?.length ? { tool_calls: m.tool_calls.map((c) => ({ ...c, function: { ...c.function, arguments: scrub(c.function.arguments) } })) } : {}),
    };
  });
  return { ...line, system: scrub(line.system), messages };
}

/** Pure: the samples held out, `n` of them, the same for the same samples
 *  however often it is built: the first by a hash of each run's id. */
export function heldOutOf(runs: readonly string[], n: number): Set<string> {
  const order = [...new Set(runs)].sort((a, b) => {
    const ha = createHash("sha256").update(a).digest("hex");
    const hb = createHash("sha256").update(b).digest("hex");
    return ha < hb ? -1 : ha > hb ? 1 : 0;
  });
  return new Set(order.slice(0, Math.max(0, n)));
}

/** What a masked secret reads as: the shell's mask (src/shell.ts). */
export const MASKED = "[MASKED_SECRET]";

/** The shapes of common tokens, masked whatever the deployment holds. */
const TOKEN_SHAPES: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g, // OpenAI, Anthropic (sk-ant-…), OpenRouter (sk-or-…)
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{40,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g, // GitLab
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\bAIza[0-9A-Za-z_-]{35}\b/g, // Google API key
  /\bya29\.[0-9A-Za-z_-]{20,}/g, // Google OAuth access token
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // a JWT
  /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}/g, // Stripe
  /\bbklv1_[A-Za-z0-9_-]{20,}/g, // a Baklava token
];
/** `Bearer <token>` keeps the word. */
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/-]{20,}=*/g;

/** Values shorter than this are never masked by value: a secret is longer,
 *  and a short one ("1", "true") would mask ordinary words. */
const MIN_SECRET = 8;

/** Pure: `text` with each of `values` and every token shape masked. */
export function scrubber(values: readonly string[]): (text: string) => string {
  const vals = [...new Set(values.filter((v) => typeof v === "string" && v.length >= MIN_SECRET))].sort((a, b) => b.length - a.length);
  return (text) => {
    if (!text) return text;
    let out = text;
    for (const v of vals) if (out.includes(v)) out = out.split(v).join(MASKED);
    for (const re of TOKEN_SHAPES) out = out.replace(re, MASKED);
    return out.replace(BEARER, `$1${MASKED}`);
  };
}

/** Whether an environment variable's name says it holds a credential. */
export const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|MACAROON|PRIVATE|AUTH/i;

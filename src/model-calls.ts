/**
 * RECORDED MODEL CALLS (plans/datasets-and-training.md item 4). A trial that
 * asks (`trial({ record })` → `RunTrial.record` → `StepContext.calls`) keeps
 * every model call of its samples' runs, so a dataset can be built from the
 * ones whose checks passed (src/datasets.ts).
 *
 * Recorded at the AI SDK's level, the standardized prompt, tools and answer
 * every provider is handed, and written in the OpenAI chat format strut
 * sends an OpenAI-compatible model (`@ai-sdk/openai`'s chat converter, which
 * a Tinker model is served through). So a dataset is the same whatever
 * provider answered: a Sonnet sample trains Inkling on what Inkling is sent.
 * What a text model cannot be sent is a line naming it: a file or an image
 * is `[image/png]`, and a call a provider ran itself is left out. A model's
 * reasoning is kept, as `reasoning_content` on its message: the
 * OpenAI-compatible chat format sends it back that way (Tinker's), and a
 * trainer renders it as the model's thinking.
 *
 * One record per AGENT LOOP, written whole at each of its calls: a loop's
 * history only grows, so its last call holds every turn before it. A call
 * whose request does not carry on from the loop's last one (a compaction
 * rewrote the history, the system prompt changed) starts a new record.
 * Nothing here changes a request: the middleware reads a call's params and
 * watches its answer go by.
 */
import { createHash } from "node:crypto";
import type { ModelCalls } from "./core.js";

/** A tool as the model is told of it: OpenAI's function, which every trainer's renderer reads. */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ChatToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

/** A message in the OpenAI chat format, its content always text. An
 *  assistant's `reasoning_content` is its reasoning's text, where it had any. */
export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; reasoning_content?: string; tool_calls?: ChatToolCall[] }
  | { role: "tool"; tool_call_id: string; name: string; content: string };

/** One agent loop's calls, as its last call had them. */
export interface RecordedLoop {
  run: string;
  /** The step that made the calls, by its path in the run. */
  step: string;
  /** "<provider>/<model id>". */
  model: string;
  /** Its first call and its last, epoch ms, and how many it made. */
  at: number;
  last: number;
  calls: number;
  /** The system prompt the calls opened with. */
  system: string;
  /** The tools its last call was offered. */
  tools: ToolSpec[];
  /** Its last call's history, then that call's answer. */
  messages: ChatMessage[];
  /** The messages before this index were in its first call's request (the
   *  task, and a session's earlier turns): those after are the loop's own. */
  from: number;
}

/** A file or an image the model saw, as a line names it. */
const fileLine = (part: { mediaType?: unknown; filename?: unknown }) => `[${typeof part.mediaType === "string" && part.mediaType ? part.mediaType : "file"}${typeof part.filename === "string" && part.filename ? ` ${part.filename}` : ""}]`;

/** A tool result's output as the chat format sends it: text as it is, JSON as
 *  its text, an error as `{"error": …}` (the converter's), content as its
 *  text parts a line each. */
function outputText(output: any): string {
  switch (output?.type) {
    case "text":
      return String(output.value ?? "");
    case "json":
      return JSON.stringify(output.value ?? null);
    case "error-text":
    case "error-json":
      return JSON.stringify({ error: output.value ?? null });
    case "execution-denied":
      return typeof output.reason === "string" && output.reason ? output.reason : "Tool call execution denied.";
    case "content":
      return (Array.isArray(output.value) ? output.value : []).map((p: any) => (p?.type === "text" ? String(p.text ?? "") : fileLine(p ?? {}))).join("\n");
    default:
      return output === undefined ? "" : JSON.stringify(output);
  }
}

const argumentsOf = (input: unknown): string => (typeof input === "string" ? input : JSON.stringify(input ?? {}));

/** An answer's or a prompt's assistant content as one message: its text, its
 *  reasoning's text (a redacted one has none), and the calls the model asked
 *  of strut's tools (a call the provider ran itself has no result here). */
function assistantOf(parts: any[]): ChatMessage {
  let text = "";
  let reasoning = "";
  const calls: ChatToolCall[] = [];
  for (const p of parts) {
    if (p?.type === "text") text += String(p.text ?? "");
    else if (p?.type === "reasoning") reasoning += String(p.text ?? "");
    else if (p?.type === "tool-call" && !p.providerExecuted) calls.push({ id: String(p.toolCallId), type: "function", function: { name: String(p.toolName), arguments: argumentsOf(p.input) } });
  }
  return { role: "assistant", content: text, ...(reasoning ? { reasoning_content: reasoning } : {}), ...(calls.length ? { tool_calls: calls } : {}) };
}

/** A message without its reasoning: what says whether a call carries on from
 *  the loop's last, so a host that sends less of a model's reasoning back
 *  than it answered with still has one loop. */
function withoutReasoning(m: ChatMessage): ChatMessage {
  if (m.role !== "assistant" || m.reasoning_content === undefined) return m;
  const { reasoning_content: _, ...rest } = m;
  return rest;
}

/** Pure: an AI SDK prompt (`LanguageModelV4Prompt`) in the chat format: the
 *  system messages it opens with, and every message after. */
export function chatOf(prompt: readonly any[]): { system: string; messages: ChatMessage[] } {
  const system: string[] = [];
  const messages: ChatMessage[] = [];
  for (const m of prompt ?? []) {
    if (m?.role === "system") {
      if (messages.length) messages.push({ role: "system", content: String(m.content ?? "") });
      else system.push(String(m.content ?? ""));
    } else if (m?.role === "user") {
      const parts: any[] = Array.isArray(m.content) ? m.content : [{ type: "text", text: String(m.content ?? "") }];
      messages.push({ role: "user", content: parts.map((p) => (p?.type === "text" ? String(p.text ?? "") : fileLine(p ?? {}))).join("\n") });
    } else if (m?.role === "assistant") {
      messages.push(assistantOf(Array.isArray(m.content) ? m.content : [{ type: "text", text: String(m.content ?? "") }]));
    } else if (m?.role === "tool") {
      for (const p of Array.isArray(m.content) ? m.content : []) {
        if (p?.type === "tool-result") messages.push({ role: "tool", tool_call_id: String(p.toolCallId), name: String(p.toolName), content: outputText(p.output) });
      }
    }
  }
  return { system: system.join("\n\n"), messages };
}

/** Pure: a generated answer (`LanguageModelV4Content[]`) as the assistant message it adds. */
export const answerOf = (content: readonly any[]): ChatMessage => assistantOf([...(content ?? [])]);

const hash = (s: string) => createHash("sha1").update(s).digest("base64");

/** Each loop's name carries its first call's time, unique in this process. */
let lastStamp = 0;
const stamp = () => (lastStamp = Math.max(Date.now(), lastStamp + 1));

const warned = new Set<string>();

/**
 * `model` recording every call into `calls` (the run's, `StepContext.calls`):
 * the loop's record written again at each call, a new one where a call does
 * not carry on from the last. `recordAs` names, for a tool the PROVIDER
 * defines (Anthropic's own text editor, which has no schema to send), the
 * function tool every other provider is offered in its place: that is what
 * it is recorded as, so the record is what a model on any provider would be
 * sent. A call that fails or is cut off is not recorded; a write that fails
 * is logged and fails no call.
 */
export async function recording(
  model: any,
  o: { calls: ModelCalls; run: string; step: string; model: string; recordAs?: Record<string, { description?: unknown; inputSchema?: unknown }> },
): Promise<any> {
  const { wrapLanguageModel, asSchema } = await import("ai");
  const standIns = new Map<string, ToolSpec>();
  const toolsOf = async (tools: readonly any[] | undefined): Promise<ToolSpec[]> => {
    const out: ToolSpec[] = [];
    for (const t of tools ?? []) {
      if (t?.type === "function") {
        out.push({ name: String(t.name), description: String(t.description ?? ""), parameters: (t.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown> });
        continue;
      }
      const name = String(t?.name ?? "");
      const as = o.recordAs?.[name];
      if (as && !standIns.has(name)) {
        const parameters = (await asSchema(as.inputSchema as any).jsonSchema) as Record<string, unknown>;
        standIns.set(name, { name, description: typeof as.description === "string" ? as.description : "", parameters });
      }
      out.push(standIns.get(name) ?? { name, description: "", parameters: { type: "object", properties: {} } });
    }
    return out;
  };
  let loop: { name: string; at: number; calls: number; from: number; sig: string[]; messages: ChatMessage[] } | undefined;
  let writes: Promise<void> = Promise.resolve();
  const warn = (err: unknown) => {
    const key = `${o.run} ${o.step}`;
    if (!warned.has(key)) console.warn(`[model-calls] ${o.step} of run ${o.run}: a call was not recorded: ${err instanceof Error ? err.message : String(err)}`);
    warned.add(key);
  };
  const keep = (params: any, answer: ChatMessage): Promise<void> => put(params, answer).catch(warn);
  const put = async (params: any, answer: ChatMessage): Promise<void> => {
    const chat = chatOf(params?.prompt ?? []);
    const { system } = chat;
    const sig = [hash(system), ...chat.messages.map((m) => hash(JSON.stringify(withoutReasoning(m))))];
    // The same request again (a retry) carries on too: its answer replaces the last.
    const carries = loop && sig.length >= loop.sig.length && loop.sig.every((s, i) => s === sig[i]);
    if (!carries) {
      const at = stamp();
      loop = { name: `${o.step}@${at}`, at, calls: 0, from: chat.messages.length, sig, messages: [] };
    }
    const l = loop!;
    // An earlier answer keeps the reasoning it came with where this request
    // carries less of it back.
    const messages = chat.messages.map((m, i) => {
      const was = l.messages[i];
      return m.role === "assistant" && m.reasoning_content === undefined && was?.role === "assistant" && was.reasoning_content !== undefined ? { ...m, reasoning_content: was.reasoning_content } : m;
    });
    l.calls++;
    l.sig = sig;
    l.messages = [...messages, answer];
    const record: RecordedLoop = {
      run: o.run,
      step: o.step,
      model: o.model,
      at: l.at,
      last: Date.now(),
      calls: l.calls,
      system,
      tools: await toolsOf(params?.tools),
      messages: l.messages,
      from: l.from,
    };
    // One write at a time, in call order; one that fails leaves the next to try.
    const write = writes.then(() => o.calls.put(l.name, record));
    writes = write.catch(() => {});
    await write;
  };
  return wrapLanguageModel({
    model,
    middleware: {
      wrapGenerate: async ({ doGenerate, params }) => {
        const r = await doGenerate();
        await keep(params, answerOf(r.content));
        return r;
      },
      wrapStream: async ({ doStream, params }) => {
        const r = await doStream();
        const parts: any[] = [];
        let text = "";
        let reasoning = "";
        let failed = false;
        const watch = new TransformStream<any, any>({
          transform(part, ctrl) {
            if (part?.type === "text-delta") text += String(part.delta ?? "");
            else if (part?.type === "reasoning-delta") reasoning += String(part.delta ?? "");
            else if (part?.type === "tool-call") parts.push(part);
            else if (part?.type === "error") failed = true;
            ctrl.enqueue(part);
          },
          async flush() {
            if (!failed) await keep(params, answerOf([{ type: "reasoning", text: reasoning }, { type: "text", text }, ...parts]));
          },
        });
        return { ...r, stream: r.stream.pipeThrough(watch) };
      },
    },
  });
}

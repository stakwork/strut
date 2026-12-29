/**
 * RECORDED model steps (plans/app-journeys.md "How it runs" 4): in a
 * journey's throwaway strut the steps that call a model (`llm`, `agent`)
 * are wrapped.
 *
 * - `full`: the real step runs — billed to the person running the journey,
 *   with the server's model keys and gateway and nothing else of its
 *   secrets — and its output is recorded.
 * - `free`: the output is the last recording's. A step with none fails
 *   with `needs_recording:`, and the journey reports "needs one full run",
 *   never a failure of the app.
 *
 * A recording is keyed by where the call is, not by its prompt: the step's
 * path in its workflow and how many times the journey reached it before. A
 * prompt carries ids and times that differ every run; the place does not.
 * One JSON file per journey, beside it in the app's directory or the
 * server's data directory (./runner.ts says which).
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { SecretsCapability } from "../capabilities.js";
import type { AnyStepDef, StepContext } from "../core.js";
import type { LlmAuth } from "../llm.js";
import type { JourneyMode } from "./play.js";

/** The step types that call a model. */
export const RECORDED_STEPS: readonly string[] = ["llm", "agent"];

/** Secrets a model step may read in a throwaway strut: model keys alone —
 *  the built-in providers' keys, the default model, and the providers the
 *  host added (`STRUT_PROVIDERS`, each record carrying its own key), so a
 *  model on a record runs there too. */
export const MODEL_SECRET = /^(ANTHROPIC|OPENAI|OPENROUTER|GOOGLE_GENERATIVE_AI|GEMINI|XAI|GROQ|MISTRAL|DEEPSEEK|MAPLE|NUMES|TOKENFACTORY|TINKER)_API_KEY$|^STRUT_LLM_(MODEL|PROVIDER)$|^STRUT_PROVIDERS$/;

export interface Recording {
  /** `<step path>#<n>` → the step's output. */
  calls: Record<string, { type: string; output: unknown }>;
}

/** The live server's model access, for full mode. */
export interface ModelAccess {
  secrets?: SecretsCapability;
  llmAuth?: LlmAuth;
  /** Who the calls are billed to: the person running the journey. */
  principal?: string;
}

export class Recorder {
  readonly missing: string[] = [];
  readonly recorded: string[] = [];
  /** Dollars the real model calls cost (full mode), as each step reported. */
  cost = 0;
  /** Dollars the apps' model calls cost in this play, real (full mode) or
   *  as recorded (free mode): what one more person on the journey costs
   *  (`calls.json`'s `cost`, a scale run's estimate). */
  appCost = 0;
  private readonly seen = new Map<string, number>();
  private constructor(
    private readonly file: string,
    private readonly mode: JourneyMode,
    private readonly recording: Recording,
    private readonly access: ModelAccess,
  ) {}

  static async open(file: string, mode: JourneyMode, access: ModelAccess = {}): Promise<Recorder> {
    let recording: Recording = { calls: {} };
    if (mode === "free") {
      try {
        recording = JSON.parse(await readFile(file, "utf8")) as Recording;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
    return new Recorder(file, mode, recording, access);
  }

  /** Each of `steps` wrapped: a registry to lay over the copy's. */
  wrap(steps: Record<string, AnyStepDef | undefined>): Record<string, AnyStepDef> {
    const out: Record<string, AnyStepDef> = {};
    for (const type of RECORDED_STEPS) {
      const inner = steps[type];
      if (inner) out[type] = { ...inner, run: (cfg: unknown, ctx: StepContext<unknown>) => this.call(type, inner, cfg, ctx) } as AnyStepDef;
    }
    return out;
  }

  /** Write what full mode recorded. Nothing in free mode. */
  async save(): Promise<void> {
    if (this.mode !== "full" || !this.recorded.length) return;
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(this.file, `${JSON.stringify(this.recording, null, 2)}\n`);
  }

  private async call(type: string, inner: AnyStepDef, cfg: unknown, ctx: StepContext<unknown>): Promise<unknown> {
    const place = ctx.path || type;
    const n = this.seen.get(place) ?? 0;
    this.seen.set(place, n + 1);
    const key = `${place}#${n}`;
    if (this.mode === "free") {
      const hit = this.recording.calls[key];
      if (hit) {
        this.appCost += costOf(hit.output);
        return hit.output;
      }
      this.missing.push(key);
      throw new Error(`needs_recording: no recorded answer for the model call at ${key} — run this journey once in full mode`);
    }
    const services = { ...(ctx.services as Record<string, unknown>), secrets: modelSecrets(this.access.secrets), ...(this.access.llmAuth ? { llmAuth: this.access.llmAuth } : {}) };
    const output = await (inner.run as (c: unknown, x: StepContext<unknown>) => Promise<unknown>)(cfg, {
      ...ctx,
      services,
      ...(this.access.principal ? { principal: this.access.principal } : {}),
    } as StepContext<unknown>);
    this.cost += costOf(output);
    this.appCost += costOf(output);
    this.recording.calls[key] = { type, output: JSON.parse(JSON.stringify(output ?? null)) };
    this.recorded.push(key);
    return output;
  }
}

/** A model step's `cost` in its output, dollars; 0 when it says none. */
function costOf(output: unknown): number {
  const spent = (output as { cost?: unknown } | null)?.cost;
  return typeof spent === "number" && Number.isFinite(spent) ? spent : 0;
}

/** The live secrets narrowed to model keys. */
function modelSecrets(live: SecretsCapability | undefined): SecretsCapability {
  return { get: async (name) => (MODEL_SECRET.test(name) ? live?.get(name) : undefined) };
}

import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { RUN_GET_MAX_WAIT_MS } from "../../../runs.js";
import { atPath } from "../../../journeys/journey.js";
import { sameValue } from "../../../journeys/play.js";
import { requireRuns, runInput, inFrame, callerOf } from "./_shared.js";

/**
 * The workflow instrument, as http/verify is the endpoint's: one run of a
 * workflow on one input, held to what is expected, the check contract back
 * (`{ supports, content }`). It runs where the check runs: in a fresh case's
 * strut, the workflow the work built, on the web and secrets the case gives
 * it (src/case-web.ts).
 *
 * The WORKFLOW failing is a result: no such workflow, a launch it refuses,
 * an end it was not expected to have, an answer that differs, a run that
 * does not end in time (cancelled) are each `supports: false`, `failed`
 * naming why. Only a strut with no runs to ask throws.
 */

/** How much of the answer `content` carries. */
const ANSWER_CHARS = 600;
const DEFAULT_TIMEOUT_MS = 120_000;

const END = z.enum(["success", "error"]);
const EXPECT = z.object({
  status: z.union([END, z.array(END).min(1)]).optional().describe("How the run ends, or any of several (default success)."),
  output: z.record(z.string(), z.unknown()).optional().describe('Dot path into the output → its value, e.g. { "totals.count": 2 }. A number also matches the same number as text.'),
  contains: z.array(z.string()).optional().describe("Text the answer holds: the output as JSON, or the error's message when it ends in error."),
  not_contains: z.array(z.string()).optional().describe("Text the answer never holds."),
});

const EXAMPLE = `- id: digest_flags_degraded
  type: run/verify
  config:
    workflow: service-health-digest
    input: { url: "https://status.example.com/api/degraded", service_name: search }
    expect:
      output: { healthy: false }`;

export default defineStep({
  type: "run/verify",
  description:
    "Run a workflow on an input and check its answer: { supports, content, failed?, runId?, status?, output? }. supports is false, never an error, when the workflow is missing, refuses, ends otherwise than expected, answers otherwise, or runs past timeoutMs.",
  example: EXAMPLE,
  input: z.object({
    workflow: z.string().describe("The workflow name."),
    input: runInput("The run's input."),
    params: z.record(z.string(), z.any()).optional().describe("Overrides of its params, narrower at most."),
    expect: EXPECT.optional().describe("What the run must show. Absent: that it ends in success."),
    timeoutMs: z.number().int().positive().max(600_000).optional().describe(`How long it may run (default ${DEFAULT_TIMEOUT_MS / 1000} s).`),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const runs = requireRuns(ctx.services);
    const q = await inFrame(cfg, ctx);
    const by = callerOf(ctx);
    const refuted = (failed: string[], extra: Record<string, unknown> = {}) => ({ supports: false, content: failed.join("; "), failed, ...extra });

    let runId: string;
    try {
      ({ runId } = await runs.launch(
        { workflow: q.workflow, input: q.input ?? {}, ...(q.params ? { params: q.params } : {}) },
        { ...by, ...(ctx.principal ? { principal: ctx.principal } : {}), ...(ctx.trial ? { trial: ctx.trial } : {}) },
      ));
    } catch (err) {
      return refuted([`${q.workflow} did not run: ${err instanceof Error ? err.message : String(err)}`]);
    }

    const until = Date.now() + (cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    let got = await runs.get({ workflow: q.workflow, runId }, by);
    while (got && ended(got.status) === undefined && Date.now() < until) {
      got = await runs.get({ workflow: q.workflow, runId, wait: Math.min(RUN_GET_MAX_WAIT_MS, Math.max(1, until - Date.now())) }, by);
    }
    const status = got ? ended(got.status) : undefined;
    if (!got || status === undefined) {
      await runs.cancel({ workflow: q.workflow, runId, force: true }, by).catch(() => undefined);
      return refuted([`${q.workflow} did not end within ${Math.round((cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000)} s`], { runId });
    }

    const output = "output" in got ? got.output : undefined;
    const error = "error" in got ? (got.error as { message?: string } | undefined)?.message : undefined;
    const want = cfg.expect ?? {};
    const failed: string[] = [];
    const wantStatus = [want.status ?? "success"].flat();
    if (!(wantStatus as string[]).includes(status)) failed.push(`ended ${status}${error ? ` (${error.slice(0, 300)})` : ""}, expected ${wantStatus.join(" or ")}`);
    for (const [path, value] of Object.entries(want.output ?? {})) {
      const at = atPath(output, path);
      if (!sameValue(at, value)) failed.push(`${path} = ${clip(JSON.stringify(at) ?? "nothing")}, expected ${clip(JSON.stringify(value))}`);
    }
    const said = status === "error" ? (error ?? "") : (JSON.stringify(output) ?? "");
    for (const s of want.contains ?? []) if (!said.includes(s)) failed.push(`the answer does not hold "${s}"`);
    for (const s of want.not_contains ?? []) if (said.includes(s)) failed.push(`the answer holds "${s}"`);

    const answer = status === "error" ? `error: ${error ?? "(no message)"}` : clip(said, ANSWER_CHARS);
    return failed.length
      ? refuted(failed, { runId, status, output, content: `${failed.join("; ")} — it answered ${answer}` })
      : { supports: true, content: `${q.workflow} ended ${status}: ${answer}`, runId, status, output };
  },
});

/** A run's end, or undefined while it goes on. A run waiting on someone has not ended. */
function ended(status: string | undefined): "success" | "error" | "cancelled" | undefined {
  return status === "success" || status === "error" || status === "cancelled" ? status : undefined;
}

const clip = (s: string, n = 200) => (s.length > n ? `${s.slice(0, n)}…` : s);

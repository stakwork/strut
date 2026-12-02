import { z } from "zod";
import { defineStep, withMedia } from "../../../core.js";
import { type Ctx, browserOf, CAPTURE_VERBS, shotSinkOf, timeoutMs, viewport } from "./_shared.js";

export default defineStep({
  type: "browser/capture",
  description:
    "The declared shot in one call: open `url`, run `steps` in order, settle (+ `wait` ms), screenshot, and drain the page's errors. Each step is { do: <verb>, ...that verb's input } — do: goto | click | fill | type | press | keydown | keyup | select | hover | scroll | wait | text | evaluate | back, e.g. { do: \"click\", selector: \"text=Annual\" } or { do: \"wait\", text: \"Total\" }; a key held by keydown and not let go of by keyup is let go of when the list ends. A step whose target matches nothing fails the whole capture with the step named. Returns { path, dir, url, width, height, bytes, browser, errors, pageUrl, title } — the PNG as shots/NNN.png under `dir` (the run's artifacts, or the job's directory when the run was launched under a job) with `url` its served link, `browser` the browser that took it, the console/network errors observed (empty when the page was clean), and where the page ended up after the steps. For a page you can script; an agent that must look and decide uses the atomic steps instead.",
  input: z.object({
    url: z.string().describe("http(s) URL to open"),
    steps: z
      .array(z.looseObject({ do: z.enum(CAPTURE_VERBS) }))
      .optional()
      .describe("ordered actions before the shot, each the input of the step it names plus `do`"),
    fullPage: z.boolean().optional().describe("shoot the whole scrollable page"),
    wait: z.number().int().nonnegative().optional().describe("extra ms to settle before the shot"),
    viewport,
    timeoutMs,
  }),
  output: z.object({
    path: z.string(),
    dir: z.string(),
    url: z.string(),
    width: z.number(),
    height: z.number(),
    bytes: z.number(),
    browser: z.string().optional().describe("the browser that took it: `unblockable-browser · Chromium 142`, `Playwright · Chromium 142`"),
    errors: z.array(z.string()),
    pageUrl: z.string().describe("the page's URL after the steps — not the artifact's"),
    title: z.string(),
  }),
  async run(cfg, ctx: Ctx) {
    const { small, ...out } = await browserOf(ctx).capture(ctx.runId, cfg, shotSinkOf(ctx));
    // As an agent tool the model sees the 0.6× frame beside the JSON.
    return withMedia(out, [{ mediaType: "image/png", data: small, filename: out.path }]);
  },
});

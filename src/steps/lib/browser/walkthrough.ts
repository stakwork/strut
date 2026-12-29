import { z } from "zod";
import { defineStep, withMedia } from "../../../core.js";
import { type Ctx, browserOf, CAPTURE_VERBS, shotSinkOf, timeoutMs, viewport } from "./_shared.js";

export default defineStep({
  type: "browser/walkthrough",
  description:
    "browser/verify that records a frame after each step with a `caption`: for a flow a person scrubs through (sign up, confirm, land), not one page (use browser/verify). " +
    "Caption only what a person should see, never a wait, and keep it to a few frames. It runs signed out, so sign in within `steps`. " +
    "To show it to the person, list the returned `artifact` among the job's artifacts as given.",
  input: z.object({
    url: z.string().describe("http(s) URL; on a job usually {{ input.urls.pod }} plus a path"),
    title: z.string().optional().describe("what the recording shows, for the person"),
    caption: z.string().optional().describe("opening frame's caption (default: page title)"),
    steps: z
      .array(z.looseObject({ do: z.enum(CAPTURE_VERBS), caption: z.string().optional().describe("take a frame after this step, with this caption") }))
      .optional()
      .describe("actions, each { do: <verb>, ...that browser step's input, caption? }"),
    wait: z.number().int().nonnegative().optional().describe("extra ms to settle before each frame"),
    expect: z
      .object({
        text: z.array(z.string()).optional().describe("each visible (case-insensitive substring)"),
        url: z.string().optional().describe("final URL: a glob (** any, * one segment), else a substring"),
        selector: z.array(z.string()).optional().describe("each matches an element (Playwright selector)"),
        noErrors: z.boolean().optional().describe("no console, page, request or HTTP error"),
        evaluate: z.string().optional().describe("JavaScript in the page; holds when truthy"),
      })
      .optional()
      .describe("what must hold after the steps; none = the page opened and every step ran"),
    viewport,
    timeoutMs,
  }),
  output: z.object({
    supports: z.boolean(),
    content: z.string(),
    locator: z.object({ path: z.string(), url: z.string() }).describe("the recording's manifest: walkthroughs/NNN/walkthrough.json, and its served link"),
    kind: z.literal("walkthrough").describe("the artifact kind to list it under"),
    artifact: z
      .object({ id: z.string(), kind: z.literal("walkthrough"), title: z.string(), path: z.string() })
      .describe("the recording as one of the job's artifacts: list it as given"),
    browser: z.string().optional().describe("the browser that took the frames, as the manifest says: `Playwright · Chromium 142`"),
    frames: z.array(z.object({ file: z.string(), caption: z.string(), url: z.string() })),
    errors: z.array(z.string()),
    pageUrl: z.string().describe("the page's URL after the steps"),
    title: z.string(),
    failed: z.array(z.string()),
  }),
  async run(cfg, ctx: Ctx) {
    const { small, path, url, browser, frames, supports, content, failed, errors, pageUrl, title } = await browserOf(ctx).walkthrough(ctx.runId, cfg, shotSinkOf(ctx));
    // As an agent tool the model sees the last frame, 0.6×, beside the verdict.
    const last = frames[frames.length - 1]!;
    // The entry names the MANIFEST, never the directory: every viewer plays
    // a walkthrough.json (an agent once listed walkthroughs/001 and the
    // person got a folder listing).
    const artifact = { id: `walkthrough-${path.split("/").slice(-2, -1)[0] ?? "1"}`, kind: "walkthrough" as const, title: cfg.title || title || "Recording", path };
    return withMedia(
      { supports, content, locator: { path, url }, kind: "walkthrough" as const, artifact, ...(browser ? { browser } : {}), frames, errors, pageUrl, title, failed },
      [{ mediaType: "image/png", data: small, filename: last.file }],
    );
  },
});

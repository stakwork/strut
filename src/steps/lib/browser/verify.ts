import { z } from "zod";
import { defineStep, withMedia } from "../../../core.js";
import { type Ctx, browserOf, CAPTURE_VERBS, shotSinkOf, timeoutMs, viewport } from "./_shared.js";

export default defineStep({
  type: "browser/verify",
  description:
    "Check a page: open `url`, run `steps`, screenshot it, then test `expect`; answers { supports, content, locator }. " +
    "A page that fails (HTTP 400+, a step that matched nothing, an expectation that does not hold) is supports: false with `failed`; it throws only when the url does not open at all or a selector or script does not parse. " +
    "It runs in its own signed-out browser, so a page behind a sign-in signs in within `steps`.",
  input: z.object({
    url: z.string().describe("http(s) URL; on a job usually {{ input.urls.pod }} plus a path"),
    steps: z
      .array(z.looseObject({ do: z.enum(CAPTURE_VERBS) }))
      .optional()
      .describe("actions before the shot, each { do: <verb>, ...that browser step's input }"),
    wait: z.number().int().nonnegative().optional().describe("extra ms to settle before the shot"),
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
    locator: z.object({ path: z.string(), url: z.string() }).describe("the screenshot: path under the directory it was written to, and its served link"),
    browser: z.string().optional().describe("the browser that took it: `unblockable-browser · Chromium 142`, `Playwright · Chromium 142`"),
    errors: z.array(z.string()),
    pageUrl: z.string().describe("the page's URL after the steps — not the screenshot's"),
    title: z.string(),
    failed: z.array(z.string()),
  }),
  async run(cfg, ctx: Ctx) {
    const { small, path, url, browser, supports, content, failed, errors, pageUrl, title } = await browserOf(ctx).verify(ctx.runId, cfg, shotSinkOf(ctx));
    // As an agent tool the model sees the 0.6× frame beside the verdict.
    return withMedia({ supports, content, locator: { path, url }, ...(browser ? { browser } : {}), errors, pageUrl, title, failed }, [{ mediaType: "image/png", data: small, filename: path }]);
  },
});

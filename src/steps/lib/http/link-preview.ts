import { z } from "zod";
import { defineStep } from "../../../core.js";
import { fetchLinkPreview } from "../../../link-preview.js";

/**
 * Fetch safe preview metadata (hostname, page title, description, favicon
 * data URL, frameability) for an http(s) URL. SSRF-guarded and cached in
 * memory; never throws on unreachable hosts.
 */
export default defineStep({
  type: "http/link-preview",
  description: "Fetch safe link preview metadata (host, title, description, favicon data URL, frameability) for an http(s) URL.",
  effect: "read",
  input: z.object({
    url: z.string().url().describe("The http(s) URL to preview"),
  }),
  output: z.object({
    url: z.string(),
    host: z.string(),
    title: z.string().nullable(),
    description: z.string().nullable(),
    favicon: z.string().nullable(),
    frameable: z.boolean(),
  }),
  async run(cfg) {
    return fetchLinkPreview(cfg.url);
  },
});

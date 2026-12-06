import { createHash } from "node:crypto";
import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { HttpCapability, StrutCapabilities } from "../../../capabilities.js";
import { githubError } from "./pr-status.js";

const EXAMPLE = `- id: runs
  type: github/api
  config:
    path: "/repos/{{ input.repo }}/actions/runs"
    query: { branch: main, per_page: 5 }`;

export const API = "https://api.github.com";

/** A body longer than this goes to a file: a list of workflow runs is
 *  hundreds of kilobytes of URLs, and the model reads what it needs with jq. */
export const INLINE_CHARS = 20_000;

export type Query = Record<string, string | number | boolean>;

export interface ApiRead {
  status: number;
  /** The body, when it is short enough to read here. */
  body?: unknown;
  /** Else the file it was written to, and its size. */
  path?: string;
  bytes?: number;
  /** The next page's path, when GitHub says there is one: pass it as `path`. */
  next?: string;
}

/** An API path (or a URL on api.github.com a response linked to) as a URL
 *  on api.github.com — never another host, so the token goes nowhere else. */
export function apiUrl(path: string, query?: Query): URL {
  const raw = path.trim();
  const url = new URL(/^https?:\/\//i.test(raw) ? raw : "/" + raw.replace(/^\/+/, ""), API);
  if (url.origin !== API) throw new Error(`github/api: ${path} is not on ${API} — name an API path, "/repos/owner/repo/…"`);
  url.hash = "";
  for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, String(v));
  return url;
}

/** The `rel="next"` page of a Link header, as a path to pass back. */
export function nextPage(link: string | undefined): string | undefined {
  const m = /<([^>]+)>\s*;\s*rel="next"/.exec(link ?? "");
  if (!m) return undefined;
  try {
    const u = new URL(m[1]!);
    return u.origin === API ? u.pathname + u.search : undefined;
  } catch {
    return undefined;
  }
}

/** GET one API path with `token` (none: what anyone may read). A refusal
 *  throws in pr-status's words; a long body is handed to `write`. */
export async function readApi(
  http: HttpCapability,
  a: { path: string; query?: Query; token?: string; write?: (rel: string, text: string) => Promise<string> },
): Promise<ApiRead> {
  const url = apiUrl(a.path, a.query);
  const res = await http(url.toString(), {
    method: "GET",
    headers: { accept: "application/vnd.github+json", "user-agent": "strut", ...(a.token ? { authorization: `Bearer ${a.token}` } : {}) },
    timeout: 60_000,
  });
  const what = `read ${url.pathname}`;
  if (res.status >= 400) {
    const message = (res.body as { message?: unknown } | undefined)?.message;
    throw githubError({ status: res.status, message: typeof message === "string" ? message : typeof res.body === "string" ? res.body : "" }, what);
  }
  const next = nextPage(res.headers["link"]);
  const text = typeof res.body === "string" ? res.body : JSON.stringify(res.body, null, 2) ?? "";
  if (text.length <= INLINE_CHARS || !a.write) return { status: res.status, body: res.body, ...(next ? { next } : {}) };
  const slug = url.pathname.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "root";
  const hash = createHash("sha256").update(url.toString()).digest("hex").slice(0, 8);
  const path = await a.write(`github-api/${slug}-${hash}.${typeof res.body === "string" ? "txt" : "json"}`, text);
  return { status: res.status, path, bytes: Buffer.byteLength(text), ...(next ? { next } : {}) };
}

/**
 * Any read of the GitHub REST API, as the run's person — their token, never
 * in bash (plans/repo-agent.md §4.6: the GET-only door, the token kept in
 * strut). What has no step of its own: a repository's Actions runs, a
 * workflow's runs on a branch, issues, releases, commits.
 */
export default defineStep({
  type: "github/api",
  secrets: ["GITHUB_TOKEN"],
  effect: "read",
  description:
    `Read the GitHub REST API (GET only) with the GITHUB_TOKEN secret, the person's own: whatever has no step of its own — a repository's Actions runs and their jobs, a workflow's runs on a branch, issues, releases, commits, a file's contents. ` +
    `path is the API path ("/repos/owner/repo/actions/runs"), query its parameters (branch, status, per_page, …). ` +
    `Output: { status, body }; a body over ${INLINE_CHARS.toLocaleString("en-US")} characters is written to a file instead, { status, path, bytes }, to read with jq or rg in bash. next is the next page's path, when there is one. ` +
    `A pull request has steps of its own: github/pr-status (its checks, failed logs included) and github/fetch-pr (its conversation). ` +
    `Without a token, public repositories only. Fails with "github_unauthorized: …", "github_not_found: …" (the token cannot see it), "github_rate_limited: …" or "github_error: …".\n\n${EXAMPLE}`,
  input: z.object({
    path: z.string().min(1).describe('the API path, "/repos/owner/repo/actions/runs" — or a next page or a URL on https://api.github.com a response gave'),
    query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe("query parameters, by name"),
  }),
  output: z.object({
    status: z.number(),
    body: z.any().optional(),
    path: z.string().optional(),
    bytes: z.number().optional(),
    next: z.string().optional(),
  }),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const http = ctx?.services?.http;
    if (!http) throw new Error("github/api: no http capability");
    const token = await ctx?.services?.secrets?.get("GITHUB_TOKEN");
    // A long body goes in the run's files, where `bash` can read it by its path.
    const artifacts = ctx?.services?.artifacts;
    const write = artifacts && ctx?.runId ? (rel: string, text: string) => artifacts.write(ctx.runId, rel, text) : undefined;
    return readApi(http, { path: cfg.path, ...(cfg.query ? { query: cfg.query } : {}), ...(token ? { token } : {}), ...(write ? { write } : {}) });
  },
});

/**
 * The static check on a custom step's SOURCE: does it reach past
 * `ctx.services`? A step gets the shell, files, the network and credentials
 * through the services bag — recordable by a cassette, secrets masked, the
 * child env scrubbed. The three ways around it that this finds:
 *
 * - importing `node:child_process`, `node:fs`, `node:net` / `http` / `https`
 *   (and the other modules below) — the shell, the disk and the wire direct;
 * - reading `process.env` — the server's own env, where the deployment's
 *   keys arrive (empty once the default server scrubbed it, src/env.ts, but
 *   a step must not depend on that);
 * - calling the global `fetch` — the wire without the cassette or masking;
 * - opening the graph itself (`openGraphBackend` and its siblings): that is
 *   the deployment's own connection, shared with the workspace and claims —
 *   a step that closed it took a swarm's graph down (2026-10-28).
 *
 * Where it runs: the builder's `create_step` / `edit_step` (and their meta/*
 * twins) REFUSE on a finding — the model-authored door, where the prompt
 * already says all three; `POST /steps` WARNS and answers with the findings,
 * since a host's own step is the host's call. The registry WARNS when it
 * loads a workspace step from disk, whoever put it there (registry.ts
 * `warnPastServices`) — static, so it holds under Node's own type stripping
 * and under tsx alike; a later strut refuses to load there. Comments are
 * ignored. A determined author can get around a regex; that refusal, and
 * one day a worker or a container, is the enforcement.
 *
 * `servicesPastVisitor` is the other question, asked of a custom step an
 * APP grants (src/apps/apps.ts, a build's warning): does it reach a service
 * a visitor's call never carries — the shell, files, the app's own tables?
 * `servicesPastWorker` asks it of a package's worker step, which a signed-in
 * visitor's call runs with its package's own reach.
 */

/** Module → what to use instead. Matched with or without the `node:` prefix. */
export const RISKY_MODULES: Record<string, string> = {
  child_process: "ctx.services.shell — a subprocess with a scrubbed env, recordable",
  fs: "ctx.services.artifacts — the run's own files",
  "fs/promises": "ctx.services.artifacts — the run's own files",
  net: "ctx.services.http",
  http: "ctx.services.http",
  https: "ctx.services.http",
  http2: "ctx.services.http",
  dns: "ctx.services.http",
  tls: "ctx.services.http",
  dgram: "ctx.services.http",
  worker_threads: "nothing: a step is one function over ctx.services",
  vm: "nothing: a step is one function over ctx.services",
  cluster: "nothing: a step is one function over ctx.services",
};

export interface StepLintFinding {
  /** 1-based line in the source as given. */
  line: number;
  message: string;
}

const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'](?:node:)?([a-z_]+(?:\/[a-z_]+)?)["']/g;
const ENV_RE = /\bprocess\.env\b/;
const FETCH_RE = /(?<![.\w$])fetch\s*\(/;
const GRAPH_RE = /\b(openGraphBackend|openGraphBackendFromEnv|closeGraphBackends|graphWorkspaceFromEnv)\b/;

/** Blank out comments, keeping every line where it is. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|\s)\/\/[^\n]*/g, (m, lead: string) => lead);
}

/** Every line that reaches past `ctx.services`, in order. Empty = clean. */
export function lintStepSource(source: string): StepLintFinding[] {
  const out: StepLintFinding[] = [];
  stripComments(source)
    .split("\n")
    .forEach((text, i) => {
      const line = i + 1;
      for (const m of text.matchAll(IMPORT_RE)) {
        const mod = m[1]!;
        const use = RISKY_MODULES[mod];
        if (use) out.push({ line, message: `imports ${mod} — use ${use}` });
      }
      if (ENV_RE.test(text)) {
        out.push({ line, message: "reads process.env — credentials come from ctx.services.secrets.get(NAME); the server's env holds nothing else for a step" });
      }
      if (FETCH_RE.test(text)) {
        out.push({ line, message: "calls the global fetch — use ctx.services.http(url, opts), which a cassette records and masks" });
      }
      const graph = GRAPH_RE.exec(text);
      if (graph) {
        out.push({
          line,
          message:
            `uses ${graph[1]} — the deployment's graph is ctx.services.graph, never opened or closed by a step; ` +
            "for read-only Cypher in a workflow use the graph/query step",
        });
      }
    });
  return out;
}

/**
 * What a VISITOR's call of a step carries on `ctx.services`: the public
 * view's door (`POST /public/mcp`, createStrut's `visitorBag` and
 * `signedInBag`) — keep the two in step. Reads of this server and of the
 * outside, the runs it may start and read, and nothing that runs a shell,
 * writes a file or opens the app's own tables (`appDb`).
 */
export const VISITOR_SERVICES: readonly string[] = ["http", "secrets", "graph", "runs", "people", "dataDir"];

const SERVICE_RE = /\bservices!?\s*(?:\?\.|\.)\s*([A-Za-z_$][\w$]*)|\bservices!?\s*(?:\?\.)?\[\s*["']([\w$]+)["']\s*\]/g;
const DESTRUCTURE_RE = /\{([^{}]*)\}\s*=\s*(?:[\w$]+\s*\??\.\s*)?services\b/g;

/**
 * What a package's WORKER step (`worker: true`, named in its package's
 * `provides.worker`) still lacks on a signed-in visitor's call. That call
 * runs it on the server's own services behind its package's fence, with the
 * person's own `payouts` beside them (src/apps/tools.ts `packageWorker`):
 * what the fence takes off every package's step (src/packages/fence.ts
 * `fencedServices`) and the admin doors alone are missing — and `pay` and
 * `invites` when its package does not ask for them. Keep in step with the
 * fence.
 */
export const PAST_WORKER: readonly string[] = ["automations", "earningsAdmin", "onWrites", "secretBlanks", "sellingAdmin", "sphinx", "staffAdmin", "trials"];

/** Every `ctx.services.<name>` a step's source reaches. */
function servicesUsed(source: string): string[] {
  const text = stripComments(source);
  const used = new Set<string>();
  for (const m of text.matchAll(SERVICE_RE)) used.add((m[1] ?? m[2])!);
  for (const m of text.matchAll(DESTRUCTURE_RE)) {
    for (const part of m[1]!.split(",")) {
      const name = part.split(/[:=]/)[0]!.trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) used.add(name); // never `...rest`
    }
  }
  return [...used].sort();
}

/** The `ctx.services.<name>` a step's source reaches that a visitor's call
 *  never carries (`VISITOR_SERVICES`): a member's page runs the step, a
 *  visitor's — every worker who signs in through Peel — fails. Sorted. */
export function servicesPastVisitor(source: string): string[] {
  return servicesUsed(source).filter((s) => !VISITOR_SERVICES.includes(s));
}

/** The `ctx.services.<name>` a package's worker step reaches that even a
 *  worker's call never carries (`PAST_WORKER`, and `pay` or `invites` its
 *  package does not ask for: `requires.pay`, `requires.invites`). Sorted. */
export function servicesPastWorker(source: string, grants: { pay?: boolean; invites?: boolean } = {}): string[] {
  const past = [...PAST_WORKER, ...(grants.pay ? [] : ["pay"]), ...(grants.invites ? [] : ["invites"])];
  return servicesUsed(source).filter((s) => past.includes(s));
}

/** The findings as one message, a line each. */
export function formatStepLint(findings: StepLintFinding[]): string {
  return findings.map((f) => `line ${f.line}: ${f.message}`).join("\n");
}

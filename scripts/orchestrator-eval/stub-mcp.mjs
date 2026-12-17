#!/usr/bin/env node
// The orchestrator's tools, stubbed, as a stdio MCP server for
// scripts/orchestrator-eval/run.mjs. graph_graph_get serves the Concept pages
// of CONCEPTS_DIR (a checkout's src/concepts) the way graph/graph-get does by
// name; every other tool answers a fixed, plausible result. Every call is
// appended to CALL_LOG as one JSON line. No dependencies.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { loadConcepts } from "./concepts.mjs";

const pages = loadConcepts(process.env.CONCEPTS_DIR);
const log = (entry) => process.env.CALL_LOG && appendFileSync(process.env.CALL_LOG, JSON.stringify(entry) + "\n");

const obj = (properties = {}, required = []) => ({ type: "object", properties, required });
const str = { type: "string" };
const anyObj = { type: "object", additionalProperties: true };

function graphGet({ name }) {
  const page = pages.get(String(name ?? "").toLowerCase().replace(/[^a-z0-9]/g, ""));
  if (!page) return { error: `no Concept named ${name}` };
  return {
    ref_id: `concept-${page.key}`,
    node_type: "Concept",
    name: page.name,
    properties: { name: page.name, description: page.description, docs: page.docs },
    children: page.children.map((c) => ({ ref_id: `concept-${c.key}`, node_type: "Concept", name: c.name, description: c.description, children: c.children.map((g) => g.name) })),
    paths: page.path.length ? [page.path] : [],
  };
}

const TOOLS = {
  graph_graph_get: { schema: obj({ node_type: str, name: str, children: str, ref_id: str }), run: graphGet },
  job_start: { schema: obj({ prompt: str, title: str, kind: str, peer: str, repos: { type: "array", items: str } }, ["prompt", "title"]), run: () => ({ job: "job-stub-1", runId: "run-stub-1" }) },
  job_continue: { schema: obj({ job: str, prompt: str }, ["job", "prompt"]), run: () => ({ ok: true }) },
  job_cancel: { schema: obj({ job: str }, ["job"]), run: () => ({ ok: true }) },
  job_list: { schema: obj({ q: str }), run: () => ({ jobs: [] }) },
  job_get: { schema: obj({ job: str }, ["job"]), run: () => ({ error: "no such job" }) },
  job_read: { schema: obj({ job: str, path: str }), run: () => ({ error: "no such file" }) },
  strut_list_peers: { schema: obj({}), run: () => ({ self: { id: "home", label: "Home", repos: ["github.com/acme/site"] }, peers: [{ id: "acme-web", label: "Acme web", repos: ["github.com/acme/web-shop"] }] }) },
  strut_run_workflow: { schema: obj({ peer: str, workflow: str, input: anyObj }, ["workflow"]), run: () => ({ output: { answer: "The checkout flow is in src/checkout/: cart → address → payment (Stripe Elements) → confirmation." } }) },
  meta_get_run: { schema: obj({ runId: str, peer: str }), run: () => ({ error: "no such run" }) },
  meta_search_steps: { schema: obj({ query: str }), run: () => ({ steps: [] }) },
  meta_get_step: { schema: obj({ type: str }, ["type"]), run: () => ({ error: "no such step" }) },
  meta_run_step: { schema: obj({ type: str, config: anyObj }, ["type"]), run: () => ({ error: "no such step" }) },
  knowledge_edit_page: { schema: obj({ name: str, docs: str, description: str }), run: () => ({ proposal: "p-1", status: "pending", note: "waits on the person's card" }) },
  knowledge_add_page: { schema: obj({ name: str, parent: str, docs: str, description: str }), run: () => ({ proposal: "p-2", status: "pending", note: "waits on the person's card" }) },
  package_search: { schema: obj({ q: str }), run: () => ({ packages: [{ name: "transcribe", description: "Transcribe audio and video to text, with speakers", version: "1.2.0" }] }) },
  package_get: { schema: obj({ name: str }, ["name"]), run: () => ({ name: "transcribe", description: "Transcribe audio and video to text, with speakers", workflows: ["transcribe"] }) },
  package_concepts: { schema: obj({ name: str }), run: () => ({ concepts: [] }) },
  package_install: { schema: obj({ name: str }, ["name"]), run: () => ({ proposal: "p-3", status: "pending", note: "waits on the person's card" }) },
  app_grant: { schema: obj({ app: str, chat: { type: "boolean" }, automations: { type: "array", items: str } }, ["app"]), run: () => ({ proposal: "p-4", status: "pending", note: "waits on the card" }) },
  app_make_public: { schema: obj({ app: str }, ["app"]), run: () => ({ proposal: "p-5", status: "pending", note: "waits on an admin's card" }) },
  final_answer: {
    description: "Your FINAL answer: call it exactly once, when the work is done; it ends your turn.",
    schema: obj({
      text: str,
      start: obj({ brief: str, title: str, kind: str, peer: str, repos: { type: "array", items: str } }, ["brief", "title"]),
      artifacts: { type: "array", items: anyObj },
      ask: obj({ message: str, secret: str }, ["message"]),
    }, ["text", "artifacts"]),
    run: () => ({ ok: true }),
  },
};

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "strut", version: "0" } } });
  }
  if (msg.method === "tools/list") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { tools: Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.description ?? name.replace("_", "/"), inputSchema: t.schema })) } });
  }
  if (msg.method === "tools/call") {
    const { name, arguments: args } = msg.params;
    const out = TOOLS[name] ? TOOLS[name].run(args ?? {}) : { error: `unknown tool ${name}` };
    log({ t: Date.now(), name, args });
    return send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(out) }] } });
  }
  send({ jsonrpc: "2.0", id: msg.id, result: {} });
});

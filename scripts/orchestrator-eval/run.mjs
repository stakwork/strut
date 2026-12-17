#!/usr/bin/env node
// A local eval of orchestrator turns: each case in cases.mjs played as one
// turn by the `claude` CLI on the person's own login, with the system prompt
// src/workflows/orchestrator.yaml builds from a checkout's Concept pages and
// the orchestrator's tools stubbed (stub-mcp.mjs). It measures what a change
// to the Orchestrator page does to the turns: the decision, the pages opened,
// latency, input tokens and tool calls.
//
//   node scripts/orchestrator-eval/run.mjs --repo <checkout> --label main --out main.json [--samples 3] [--jobs 4] [--only id,id]
//   node scripts/orchestrator-eval/run.mjs --compare main.json branch.json
//
// It is not the orchestrator itself (that is a sealed workflow on a running
// strut): the same words and tool names, on Claude Code's harness. Compare two
// runs of it with each other, never with a live server's numbers.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { systemPrompt, loadConcepts } from "./concepts.mjs";
import { CASES } from "./cases.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]?.startsWith("--") || all[i + 1] === undefined ? "1" : all[i + 1]]] : acc), []));

if (args.compare) compare(args.compare, process.argv[process.argv.indexOf("--compare") + 2]);
else await run();

async function run() {
  const repo = resolve(args.repo ?? ".");
  const conceptsDir = join(repo, "src/concepts");
  const system = systemPrompt(conceptsDir, readFileSync(join(repo, "src/workflows/orchestrator.yaml"), "utf-8")) +
    "\nEnd the turn by calling final_answer with your answer: it is the reply the person gets.\n";
  const underOrchestrator = new Set(loadConcepts(conceptsDir).get("orchestrator").children.map((c) => c.name));
  const samples = Number(args.samples ?? 3);
  const only = args.only ? new Set(args.only.split(",")) : null;
  const work = CASES.filter((c) => !only || only.has(c.id)).flatMap((c) => Array.from({ length: samples }, (_, i) => ({ c, i })));
  const results = [];
  let next = 0;
  await Promise.all(Array.from({ length: Number(args.jobs ?? 4) }, async () => {
    while (next < work.length) {
      const { c, i } = work[next++];
      const r = await turn(c, conceptsDir, system);
      r.sample = i;
      r.pass = r.answer ? !!c.ok(r) : false;
      r.openedChild = r.opened.filter((n) => underOrchestrator.has(n));
      results.push(r);
      console.error(`${c.id}#${i} ${r.pass ? "pass" : "FAIL"} ${r.ms}ms in=${r.inputTokens} tools=${r.toolCalls} opened=[${r.opened.join(", ")}]${r.error ? " error=" + r.error : ""}`);
    }
  }));
  const out = { label: args.label ?? "run", repo, systemChars: system.length, model: args.model ?? "claude-sonnet-5-5", children: [...underOrchestrator], results };
  writeFileSync(args.out ?? `${out.label}.json`, JSON.stringify(out, null, 2));
  console.error(`system prompt ${system.length} chars; wrote ${args.out ?? `${out.label}.json`}`);
}

function turn(c, conceptsDir, system) {
  const dir = mkdtempSync(join(tmpdir(), "orch-eval-"));
  const callLog = join(dir, "calls.jsonl");
  const mcp = join(dir, "mcp.json");
  writeFileSync(mcp, JSON.stringify({ mcpServers: { strut: { command: process.execPath, args: [join(HERE, "stub-mcp.mjs")], env: { CONCEPTS_DIR: conceptsDir, CALL_LOG: callLog } } } }));
  const argv = [
    "-p", `${c.line ?? ""}${c.prompt}`,
    "--system-prompt", system,
    "--tools", "",
    "--strict-mcp-config", "--mcp-config", mcp,
    "--allowedTools", "mcp__strut",
    "--permission-mode", "bypassPermissions",
    "--setting-sources", "",
    "--model", args.model ?? "claude-sonnet-5-5",
    "--effort", args.effort ?? "medium",
    "--output-format", "stream-json", "--verbose",
    "--no-session-persistence",
  ];
  const started = Date.now();
  return new Promise((done) => {
    const p = spawn("claude", argv, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    let buf = "", err = "";
    p.stdout.on("data", (d) => (buf += d));
    p.stderr.on("data", (d) => (err += d));
    const timer = setTimeout(() => p.kill("SIGTERM"), 240_000);
    p.on("close", () => {
      clearTimeout(timer);
      const events = buf.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      const result = events.find((e) => e.type === "result");
      const calls = existsSync(callLog) ? readFileSync(callLog, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
      // Every model request's input, summed (fresh + cache writes + cache reads).
      const usages = events.filter((e) => e.type === "assistant" && e.message?.usage).map((e) => e.message.usage);
      const seen = new Set();
      let inputTokens = 0;
      for (const e of events.filter((e) => e.type === "assistant" && e.message?.usage)) {
        if (seen.has(e.message.id)) continue;
        seen.add(e.message.id);
        const u = e.message.usage;
        inputTokens += (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
      }
      // A turn that ends in text and never calls final_answer is still the
      // reply: the workflow falls back to `turn.text` (orchestrator.yaml, `result`).
      const text = typeof result?.result === "string" && result.subtype === "success" ? result.result : "";
      const answer = calls.filter((x) => x.name === "final_answer").at(-1)?.args ?? (text ? { text, artifacts: [], fromText: true } : undefined);
      done({
        id: c.id, section: c.section, opens: c.opens ?? null,
        ms: Date.now() - started,
        apiMs: result?.duration_api_ms ?? null,
        requests: seen.size,
        inputTokens: inputTokens || (result?.usage ? (result.usage.input_tokens ?? 0) + (result.usage.cache_creation_input_tokens ?? 0) + (result.usage.cache_read_input_tokens ?? 0) : null),
        firstInputTokens: usages[0] ? (usages[0].input_tokens ?? 0) + (usages[0].cache_creation_input_tokens ?? 0) + (usages[0].cache_read_input_tokens ?? 0) : null,
        toolCalls: calls.filter((x) => x.name !== "final_answer").length,
        calls,
        opened: calls.filter((x) => x.name === "graph_graph_get").map((x) => String(x.args?.name ?? "")),
        answer: answer ?? null,
        error: answer ? undefined : (result?.result?.slice?.(0, 200) || err.slice(0, 300) || "no final_answer"),
      });
    });
  });
}

function compare(a, b) {
  const runs = [a, b].map((f) => JSON.parse(readFileSync(f, "utf-8")));
  // Graded again here, so a case's predicate fixed after a run counts on both sides alike.
  const byId = new Map(CASES.map((c) => [c.id, c]));
  for (const r of runs) for (const t of r.results) t.pass = t.answer ? !!byId.get(t.id)?.ok(t) : false;
  const ids = [...new Set(runs.flatMap((r) => r.results.map((x) => x.id)))];
  const med = (xs) => { const s = xs.filter((x) => x != null).sort((p, q) => p - q); return s.length ? s[Math.floor((s.length - 1) / 2)] : null; };
  const mean = (xs) => xs.length ? xs.reduce((p, q) => p + q, 0) / xs.length : null;
  const stat = (rs) => ({
    n: rs.length,
    pass: rs.filter((x) => x.pass).length,
    ms: med(rs.map((x) => x.ms)),
    inTok: Math.round(mean(rs.map((x) => x.inputTokens ?? 0))),
    tools: +mean(rs.map((x) => x.toolCalls)).toFixed(1),
    child: rs.filter((x) => x.openedChild?.length).length,
    decision: [...new Set(rs.map(decision))].join(" / "),
  });
  const rows = ids.map((id) => {
    const [x, y] = runs.map((r) => stat(r.results.filter((t) => t.id === id)));
    return { id, section: runs[0].results.find((t) => t.id === id)?.section, a: x, b: y };
  });
  const all = runs.map((r) => stat(r.results));
  const lines = [
    `| case | section | pass ${runs[0].label} | pass ${runs[1].label} | child opened (${runs[1].label}) | median ms ${runs[0].label} → ${runs[1].label} | input tokens ${runs[0].label} → ${runs[1].label} | tool calls ${runs[0].label} → ${runs[1].label} | decision ${runs[0].label} | decision ${runs[1].label} |`,
    "|---|---|---|---|---|---|---|---|---|---|",
    ...rows.map((r) => `| ${r.id} | ${r.section} | ${r.a.pass}/${r.a.n} | ${r.b.pass}/${r.b.n} | ${r.b.child}/${r.b.n} | ${r.a.ms} → ${r.b.ms} | ${r.a.inTok} → ${r.b.inTok} | ${r.a.tools} → ${r.b.tools} | ${r.a.decision} | ${r.b.decision} |`),
    `| **all** | | ${all[0].pass}/${all[0].n} | ${all[1].pass}/${all[1].n} | ${all[1].child}/${all[1].n} | ${all[0].ms} → ${all[1].ms} | ${all[0].inTok} → ${all[1].inTok} | ${all[0].tools} → ${all[1].tools} | | |`,
    "",
    `System prompt: ${runs[0].systemChars} → ${runs[1].systemChars} chars.`,
  ];
  console.log(lines.join("\n"));
}

/** What the turn decided, in a word: the tool that acted, else ask / start / reply. */
function decision(t) {
  if (!t.answer) return "none";
  const acts = ["app_make_public", "app_grant", "package_install", "knowledge_add_page", "knowledge_edit_page", "strut_run_workflow", "job_start"].filter((n) => t.calls.some((c) => c.name === n));
  const parts = [...acts];
  if (t.answer.start) parts.push("start");
  if (t.answer.ask?.secret) parts.push("secret");
  else if (t.answer.ask) parts.push("ask");
  return parts.join("+") || (t.answer.text?.trim() === "[silent]" ? "silent" : "reply");
}

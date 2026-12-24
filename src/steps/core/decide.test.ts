import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileArtifactsCapability, type ArtifactsCapability } from "../../capabilities.js";
import { usageOf } from "../../core.js";
import { SPENDING_STEPS } from "../../packages/detail.js";
import { PAID_OR_SHELL } from "../../apps/tools.js";
import { PAID_OR_SHELL_STEPS } from "../../apps/apps.js";
import { ALWAYS_IN_REACH } from "../../reach.js";
import { stepRunnableProblem } from "../../public-runnable.js";
import { flowFromYaml } from "../../workspace.js";
import { runWorkflow } from "../../runner.js";
import { MemoryRunStore } from "../../store.js";
import { createRegistry } from "../registry.js";
import type { LlmAuth } from "../../llm.js";
import { setEnv } from "../../test-util/public-door.js";
import decide from "./decide.js";

// The `decide` step, OFFLINE: a stand-in `fetch` plays Gemini's Decisions
// API (and a gateway's OpenAI-compatible one), so what a call SENDS and how
// its answers and cost are read are asserted on the wire. The responses are
// the AI SDK's own fixtures for each API, renamed to these questions.

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: any;
}

function stubFetch(reply: (url: string) => unknown): { sent: Sent[]; restore: () => void } {
  const real = globalThis.fetch;
  const sent: Sent[] = [];
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    sent.push({ url, headers, body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body });
    return new Response(JSON.stringify(reply(url)), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { sent, restore: () => (globalThis.fetch = real) };
}

const secrets = {
  async get(name: string) {
    return name.endsWith("_API_KEY") ? `key-for-${name}` : undefined;
  },
  async list() {
    return [];
  },
};

const QUESTIONS = {
  is_bug: { type: "boolean", instructions: "Does the message report a bug?" },
  area: { type: "choice", instructions: "Which part of the product?", criteria: { billing: "invoices and payments", technical: "" } },
  urgency: { type: "score", instructions: "How urgent?", criteria: ["Low", "Medium", "High"] },
} as const;

/** What Gemini's Decisions API answers (POST /v1beta/decisions). */
const GEMINI_ANSWER = {
  answers: {
    is_bug: { confidence: 0.64, noul: 0.36, type: "noul" },
    area: { confidence: 0.86, choice: "billing", probabilities: { billing: 0.86, technical: 0.14 }, type: "choice" },
    urgency: {
      confidence: 0.58,
      score: 0.81,
      probabilities: { "0": 0.3, "1": 0.59, "2": 0.11 },
      legend: { "0": "Low", "1": "Medium", "2": "High" },
      type: "score",
    },
  },
  usage: { total_tokens: 193, total_input_tokens: 193, total_output_tokens: 0 },
};

/** What OpenAI's Decisions API answers, as a gateway's compatible route returns it. */
const OPENAI_ANSWER = {
  model: "gemini/gemini-decision-2",
  answers: [
    { name: "area", type: "choice", choice: "billing", confidence: 0.88, probabilities: [{ value: "technical", probability: 0.08 }, { value: "billing", probability: 0.92 }] },
    {
      name: "urgency",
      type: "score",
      score: 0.98,
      confidence: 0.79,
      probabilities: [
        { value: 0, label: "0", probability: 0.08 },
        { value: 1, label: "1", probability: 0.86 },
        { value: 2, label: "2", probability: 0.06 },
      ],
    },
    { name: "is_bug", type: "predicate", probability: 0.96 },
  ],
  usage: { input_tokens: 200, output_tokens: 0 },
};

describe("decide step", () => {
  let stub: ReturnType<typeof stubFetch> | undefined;
  let restoreEnv: (() => void) | undefined;
  beforeEach(() => {
    // No base URL from the environment (a pod's commands carry their gateway's): the SDK would send there.
    restoreEnv = setEnv({ OPENAI_BASE_URL: undefined, GOOGLE_GENERATIVE_AI_BASE_URL: undefined });
  });
  afterEach(() => {
    stub?.restore();
    stub = undefined;
    restoreEnv?.();
  });
  const ctx = (extra: Record<string, any> = {}, services: Record<string, any> = {}): any => ({
    runId: "r1",
    path: "triage/triage",
    workflow: "triage",
    services: { secrets, ...services },
    ...extra,
  });

  it("Gemini Decision direct: one call to the Decisions API, typed answers, priced at $0.10/M input", async () => {
    stub = stubFetch(() => GEMINI_ANSWER);
    const out = await decide.run({ model: "google/gemini-decision-2", state: "The invoice page 500s", questions: QUESTIONS as any }, ctx());
    assert.equal(stub.sent.length, 1);
    const s = stub.sent[0]!;
    assert.equal(s.url, "https://generativelanguage.googleapis.com/v1beta/decisions");
    assert.equal(s.headers["x-goog-api-key"], "key-for-GOOGLE_API_KEY");
    assert.equal(s.body.model, "gemini-decision-2");
    assert.deepEqual(Object.keys(s.body.questions).sort(), ["area", "is_bug", "urgency"]);
    assert.equal(s.body.questions.is_bug.type, "noul");
    assert.equal(s.body.questions.area.type, "choice");
    assert.equal(s.body.questions.urgency.type, "score");
    assert.match(JSON.stringify(s.body.input), /The invoice page 500s/);

    assert.deepEqual(out.answers.is_bug, { type: "boolean", probability: 0.36 });
    assert.equal(out.answers.area.choice, "billing");
    assert.deepEqual(out.answers.area.probabilities, { billing: 0.86, technical: 0.14 });
    assert.equal(out.answers.urgency.score, 0.81);
    assert.equal(out.model, "google/gemini-decision-2");
    assert.equal(out.usage.inputTokens, 193);
    assert.equal(out.usage.outputTokens, 0);
    assert.ok(Math.abs(out.cost - 193 * 0.1e-6) < 1e-15, String(out.cost));
    const spent = usageOf(out)!;
    assert.equal(spent.modelCalls, 1);
    assert.equal(spent.cost, out.cost);
  });

  it("no model named: Gemini Decision, where Google can answer", async () => {
    stub = stubFetch(() => GEMINI_ANSWER);
    const out = await decide.run({ state: "s", questions: QUESTIONS as any }, ctx());
    assert.equal(stub.sent[0]!.url, "https://generativelanguage.googleapis.com/v1beta/decisions");
    assert.equal(stub.sent[0]!.body.model, "gemini-decision-2");
    assert.equal(out.model, "google/gemini-decision-2");
  });

  it("JSON state is sent as JSON", async () => {
    stub = stubFetch(() => ({ answers: { is_bug: { type: "noul", noul: 0.5 } }, usage: { total_input_tokens: 9, total_output_tokens: 0 } }));
    await decide.run({ model: "gemini-decision-2", state: { title: "Crash on save", labels: ["bug"] }, questions: { is_bug: QUESTIONS.is_bug } as any }, ctx());
    assert.match(JSON.stringify(stub.sent[0]!.body.input), /Crash on save/);
  });

  it("through a gateway grant: OpenAI's Decisions API on the compatible route, the model named gemini/", async () => {
    stub = stubFetch(() => OPENAI_ANSWER);
    const grant: LlmAuth = async () => ({ apiKey: "vk-1", baseUrl: "https://gw.test", headers: { "x-macaroon": "mac-1" } });
    const out = await decide.run({ model: "google/gemini-decision-2", state: "s", questions: QUESTIONS as any }, ctx({ principal: "p" }, { llmAuth: grant }));
    assert.equal(stub.sent.length, 1);
    const s = stub.sent[0]!;
    assert.equal(s.url, "https://gw.test/openai/v1/decisions");
    assert.equal(s.body.model, "gemini/gemini-decision-2");
    assert.equal(s.headers["authorization"], "Bearer vk-1");
    assert.equal(s.headers["x-macaroon"], "mac-1");
    assert.equal(s.headers["x-goog-api-key"], undefined, "the person's grant, never a Google key");
    assert.deepEqual(
      s.body.questions.map((q: any) => [q.name, q.type]).sort(),
      [["area", "choice"], ["is_bug", "predicate"], ["urgency", "score"]],
    );
    assert.deepEqual(out.answers.is_bug, { type: "boolean", probability: 0.96 });
    assert.equal(out.answers.area.choice, "billing");
    assert.ok(Math.abs(out.cost - 200 * 0.1e-6) < 1e-15, String(out.cost));
  });

  it("a grant that explains its refusals, as the Mothership's does: the answers come, and a refusal is explained", async () => {
    const explained: string[] = [];
    const grant: LlmAuth = async () => ({
      apiKey: "vk-1",
      baseUrl: "https://gw.test",
      explainError: (err) => (explained.push((err as Error).message), "nothing is left to spend"),
    });
    const ask = () => decide.run({ model: "google/gemini-decision-2", state: "s", questions: QUESTIONS as any }, ctx({ principal: "p" }, { llmAuth: grant }));
    stub = stubFetch(() => OPENAI_ANSWER);
    assert.equal((await ask()).answers.area.choice, "billing");
    assert.deepEqual(explained, []);
    stub.restore();
    stub = stubFetch(() => ({ not: "an answer" }));
    await assert.rejects(ask, /nothing is left to spend/);
    assert.equal(explained.length, 1);
  });

  it("a workflow branches on a probability", async () => {
    const { is_bug, area } = GEMINI_ANSWER.answers;
    stub = stubFetch(() => ({ ...GEMINI_ANSWER, answers: { is_bug, area } }));
    const yaml = `name: triage
input:
  message: { type: string }
steps:
  - id: triage
    type: decide
    config:
      model: google/gemini-decision-2
      state: "{{ input.message }}"
      questions:
        is_bug: { type: boolean, instructions: "Does the message report a bug?" }
        area:
          type: choice
          instructions: Which part of the product?
          criteria: { billing: invoices and payments, technical: "" }
  - id: billing
    type: if
    config:
      cond: "{{ triage.answers.area.choice === 'billing' && triage.answers.is_bug.probability < 0.5 }}"
`;
    const store = new MemoryRunStore();
    const r = await runWorkflow(flowFromYaml("triage", "v1", yaml), { message: "Why was I charged twice?" }, await createRegistry([]), { services: { secrets }, store });
    assert.equal(r.status, "success", JSON.stringify(r.error));
    const ends = (store.getEvents("triage", r.runId) as any[]).filter((e) => e.type === "step.end");
    const triage = ends.find((e) => e.path === "triage/triage");
    assert.ok(Math.abs(triage.cost - 193 * 0.1e-6) < 1e-15, "the run's spend is on the step's step.end");
    assert.equal(triage.modelCalls, 1);
    assert.equal(ends.find((e) => e.path === "triage/billing").output, true);
  });

  it("a question needs a type it knows, and there is at least one", async () => {
    assert.equal(decide.input.safeParse({ state: "s", questions: {} }).success, false);
    assert.equal(decide.input.safeParse({ state: "s", questions: { q: { type: "box", instructions: "where?" } } }).success, false);
    assert.equal(decide.input.safeParse({ state: "s", questions: { q: { type: "score", instructions: "how?", criteria: ["only one"] } } }).success, false);
    assert.equal(decide.input.safeParse({ state: "s", questions: { q: { type: "boolean", instructions: "ok?" } } }).success, true);
  });

  it("spends like llm and agent: every list that keeps paid steps out names it", () => {
    assert.ok(SPENDING_STEPS.has("decide"));
    assert.ok(PAID_OR_SHELL.includes("decide"));
    assert.ok(PAID_OR_SHELL_STEPS.includes("decide"));
    assert.ok(ALWAYS_IN_REACH.has("decide"), "it reaches nothing but the model");
    assert.match(stepRunnableProblem("decide", { decide } as any) ?? "", /spends or runs a shell/);
    // context/memory and context/pages pick by such decisions: on each of them too. They read the graph, so a reach must name them.
    for (const picks of ["context/memory", "context/pages"]) {
      assert.ok(SPENDING_STEPS.has(picks));
      assert.ok(PAID_OR_SHELL.includes(picks));
      assert.ok(PAID_OR_SHELL_STEPS.includes(picks));
      assert.ok(!ALWAYS_IN_REACH.has(picks));
      assert.match(stepRunnableProblem(picks, {}) ?? "", /spends or runs a shell/);
    }
  });

  describe("files: what the model sees beside the state", () => {
    /** A 1×1 PNG: the screenshot a person attached. */
    const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const ONE = { is_bug: QUESTIONS.is_bug } as any;
    const NOUL = { answers: { is_bug: { type: "noul", noul: 0.9 } }, usage: { total_input_tokens: 1200, total_output_tokens: 0 } };
    let dir = "";
    let artifacts: ArtifactsCapability;
    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "strut-decide-"));
      artifacts = fileArtifactsCapability(dir);
      await artifacts.write("r1", "attachments/shot.png", Buffer.from(PNG, "base64"));
      await artifacts.write("r1", "attachments/spec.pdf", Buffer.from("%PDF-1.7\n"));
      await artifacts.write("r1", "notes/steps.md", Buffer.from("1. add a card\n2. pay"));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));
    const launched = [
      { name: "shot.png", mediaType: "image/png", size: 70, path: "attachments/shot.png" },
      { name: "spec.pdf", mediaType: "application/pdf", size: 9, path: "attachments/spec.pdf" },
    ];
    const withFiles = (extra: Record<string, any> = {}, services: Record<string, any> = {}) => ctx({ attachments: launched, ...extra }, { artifacts, ...services });

    it("direct: the run's attached screenshot and PDF go to Gemini after the state", async () => {
      stub = stubFetch(() => NOUL);
      const out = await decide.run(decide.input.parse({ model: "google/gemini-decision-2", state: "why does this keep happening?", questions: ONE }), withFiles());
      const input = stub.sent[0]!.body.input as any[];
      assert.deepEqual(input.map((b) => b.type), ["text", "text", "image", "text", "document"]);
      assert.equal(input[0].text, "why does this keep happening?");
      assert.match(input[1].text, /^\[attachment\] shot\.png \(image\/png\)$/);
      assert.deepEqual([input[2].mime_type, input[2].data], ["image/png", PNG]);
      assert.equal(input[4].mime_type, "application/pdf");
      assert.equal(out.unseen, undefined, "Gemini directly takes both");
    });

    it("through a gateway grant: the screenshot as an image URL; a PDF it cannot carry is left out and named", async () => {
      stub = stubFetch(() => ({ answers: [{ name: "is_bug", type: "predicate", probability: 0.9 }], usage: { input_tokens: 1200, output_tokens: 0 } }));
      const grant: LlmAuth = async () => ({ apiKey: "vk-1", baseUrl: "https://gw.test" });
      const out = await decide.run(decide.input.parse({ model: "google/gemini-decision-2", state: "why?", questions: ONE }), withFiles({}, { llmAuth: grant }));
      const content = stub.sent[0]!.body.input[0].content as any[];
      assert.deepEqual(content.map((c) => c.type), ["input_text", "input_text", "input_image"]);
      assert.equal(content[2].image_url, `data:image/png;base64,${PNG}`);
      assert.doesNotMatch(JSON.stringify(content), /spec\.pdf/);
      assert.deepEqual(out.unseen, [{ name: "spec.pdf", mediaType: "application/pdf" }]);
    });

    it("a LIST shows exactly those files of the run: text as its text", async () => {
      stub = stubFetch(() => NOUL);
      await decide.run(decide.input.parse({ model: "google/gemini-decision-2", state: "s", questions: ONE, attachments: ["notes/steps.md"] }), withFiles());
      const input = stub.sent[0]!.body.input as any[];
      assert.deepEqual(input.map((b) => b.type), ["text", "text"]);
      assert.match(input[1].text, /steps\.md[\s\S]*1\. add a card/);
    });

    it("none: attachments false, or a step called as an agent's tool", async () => {
      stub = stubFetch(() => NOUL);
      await decide.run(decide.input.parse({ model: "google/gemini-decision-2", state: "s", questions: ONE, attachments: false }), withFiles());
      await decide.run(decide.input.parse({ model: "google/gemini-decision-2", state: "s", questions: ONE }), withFiles({ agentTool: true }));
      for (const sent of stub.sent) assert.deepEqual(sent.body.input.map((b: any) => b.type), ["text"]);
    });

    it("a listed file that is not the run's fails the step before anything is sent", async () => {
      stub = stubFetch(() => NOUL);
      await assert.rejects(
        decide.run(decide.input.parse({ model: "google/gemini-decision-2", state: "s", questions: ONE, attachments: ["nope.png"] }), withFiles()),
        /^Error: decide: attachments: "nope\.png" is not a file of this run/,
      );
      assert.equal(stub.sent.length, 0);
    });

    it("a JSON list as the state is one value, never parts", async () => {
      stub = stubFetch(() => NOUL);
      await decide.run(decide.input.parse({ model: "google/gemini-decision-2", state: [{ title: "Crash on save" }, { title: "Card declined" }], questions: ONE, attachments: false }), ctx());
      const input = stub.sent[0]!.body.input as any[];
      assert.equal(input.length, 1);
      assert.deepEqual(JSON.parse(input[0].text), [{ title: "Crash on save" }, { title: "Card declined" }]);
    });
  });
});

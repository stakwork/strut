import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decisionParts, decisionState, modelEvaluate, takesMedia, usageFromEvaluation, type EvalQuestion } from "./evaluate.js";
import { DEFAULT_DECISION_MODEL, resolveEvaluationModel, TYPESAFE_KEY_NAME } from "./llm.js";

// OFFLINE: `modelEvaluate` through the real `experimental_decide` over two
// hand-rolled models — a decision model (jev's shape: answers with
// probabilities) and a language model wrapped in the SDK's
// DecisionLanguageModel (the fallback path) — plus the resolver's routing.

const QUESTIONS = {
  next: { type: "choice", instructions: "Which node next?", criteria: { c0: "StrutStep: fetch", c1: "StrutRun: run-1", none: "stop" } },
  severity: { type: "score", instructions: "How severe?", criteria: ["cosmetic", "workaround", "blocking"] },
  relevant_c0: { type: "boolean", instructions: "Is c0 relevant?" },
} as const satisfies Record<string, EvalQuestion>;

/** A minimal V4 decision model answering every call with `answers`. */
function fakeEvaluationModel(answers: Record<string, unknown>, seen: { calls: number; state?: unknown; questions?: unknown }) {
  return {
    specificationVersion: "v4",
    provider: "fake.evaluation",
    modelId: "fake-eval-1",
    supportedQuestionTypes: ["choice", "score", "boolean"],
    async doDecide(opts: any) {
      seen.calls++;
      seen.state = opts.state;
      seen.questions = opts.questions;
      return { answers, usage: { inputTokens: 40, outputTokens: 0 }, warnings: [] };
    },
  };
}

/** A minimal V4 language model answering every doGenerate with `object` as JSON text. */
function fakeLanguageModel(object: Record<string, unknown>, seen: { calls: number; prompt?: string }) {
  return {
    specificationVersion: "v4",
    provider: "fake",
    modelId: "fake-1",
    supportedUrls: {},
    async doGenerate(opts: any) {
      seen.calls++;
      seen.prompt = JSON.stringify(opts.prompt);
      return {
        content: [{ type: "text", text: JSON.stringify(object) }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: { inputTokens: { total: 12, noCache: 12, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 7, text: 7, reasoning: 0 } },
        warnings: [],
      };
    },
  };
}

describe("evaluate: modelEvaluate over an evaluation model", () => {
  it("passes state + questions through and returns typed answers with probabilities", async () => {
    const seen: { calls: number; state?: unknown; questions?: unknown } = { calls: 0 };
    const evaluate = modelEvaluate(fakeEvaluationModel({
      next: { type: "choice", choice: "c1", probabilities: { c0: 0.2, c1: 0.7, none: 0.1 } },
      severity: { type: "score", score: 1.4 },
      relevant_c0: { type: "boolean", probability: 0.9 },
    }, seen));
    const r = await evaluate({ state: { goal: "g" }, questions: QUESTIONS });
    assert.equal(seen.calls, 1);
    assert.deepEqual(seen.state, [{ type: "json", value: { goal: "g" } }]);
    assert.deepEqual(Object.keys(seen.questions as object), ["next", "severity", "relevant_c0"]);
    assert.deepEqual(r.answers.next, { type: "choice", choice: "c1", probabilities: { c0: 0.2, c1: 0.7, none: 0.1 } });
    assert.deepEqual(r.answers.severity, { type: "score", score: 1.4 });
    assert.deepEqual(r.answers.relevant_c0, { type: "boolean", probability: 0.9 });
    assert.deepEqual([r.usage.inputTokens, r.usage.outputTokens, r.usage.totalTokens], [40, 0, 40]);
  });

  it("a choice outside the criteria is rejected by the SDK, never accepted", async () => {
    const evaluate = modelEvaluate(fakeEvaluationModel({
      next: { type: "choice", choice: "c9" },
      severity: { type: "score", score: 1 },
      relevant_c0: { type: "boolean", probability: 0.5 },
    }, { calls: 0 }));
    await assert.rejects(evaluate({ state: "s", questions: QUESTIONS }));
  });

  it("a choice that is not the argmax (jev on a near-tie) is kept as the model chose it, usage zero", async () => {
    const evaluate = modelEvaluate(fakeEvaluationModel({
      next: { type: "choice", choice: "c0", probabilities: { c0: 0.45, c1: 0.47, none: 0.08 } },
      severity: { type: "score", score: 1 },
      relevant_c0: { type: "boolean", probability: 0.5 },
    }, { calls: 0 }));
    const r = await evaluate({ state: "s", questions: QUESTIONS });
    assert.equal(r.answers.next.choice, "c0");
    assert.equal(r.answers.relevant_c0.probability, 0.5);
    assert.equal(r.usage.totalTokens, 0);
  });

  it("no questions: no model call, empty answers", async () => {
    const seen = { calls: 0 };
    const r = await modelEvaluate(fakeEvaluationModel({}, seen))({ state: "s", questions: {} });
    assert.deepEqual(r.answers, {});
    assert.equal(seen.calls, 0);
  });
});

describe("evaluate: modelEvaluate over a wrapped language model (the fallback)", () => {
  it("one structured-output call; option codes map back to the criteria keys", async () => {
    const { Experimental_DecisionLanguageModel } = await import("@ai-sdk/provider-utils/experimental-decision");
    const seen: { calls: number; prompt?: string } = { calls: 0 };
    // The wrapper numbers questions q0.. and choice options c0.. in order.
    const lm = fakeLanguageModel({ q0: "c2", q1: 2, q2: 0.25 }, seen);
    const evaluate = modelEvaluate(new Experimental_DecisionLanguageModel({ model: lm as any }));
    const r = await evaluate({ state: { goal: "why failing" }, questions: QUESTIONS });
    assert.equal(seen.calls, 1);
    assert.match(seen.prompt!, /why failing/);
    assert.deepEqual(r.answers.next, { type: "choice", choice: "none" });
    assert.deepEqual(r.answers.severity, { type: "score", score: 2 });
    assert.deepEqual(r.answers.relevant_c0, { type: "boolean", probability: 0.25 });
    assert.deepEqual([r.usage.inputTokens, r.usage.outputTokens, r.usage.totalTokens], [12, 7, 19]);
  });
});

describe("evaluate: usageFromEvaluation", () => {
  it("flat counts, total derived when absent, missing → zeros", () => {
    assert.deepEqual(usageFromEvaluation({ inputTokens: 5, outputTokens: 2 }), { inputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2, totalTokens: 7 });
    assert.equal(usageFromEvaluation(undefined).totalTokens, 0);
  });
});

describe("resolveEvaluationModel: routing", () => {
  const secretsWith = (vals: Record<string, string>) => ({ get: async (k: string) => vals[k] });
  /** No jev key, no Google key and no host model list in the environment: only `secrets` says. */
  const withoutEnvKey = async <T>(fn: () => Promise<T>): Promise<T> => {
    const names = [TYPESAFE_KEY_NAME, "GOOGLE_API_KEY", "STRUT_MODELS"];
    const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
    for (const n of names) delete process.env[n];
    try {
      return await fn();
    } finally {
      for (const n of names) if (saved[n] !== undefined) process.env[n] = saved[n];
    }
  };

  it("'jev' resolves to typesafe/jev-latest with the key from secrets", async () => {
    const r = await withoutEnvKey(() => resolveEvaluationModel({ model: "jev", secrets: secretsWith({ [TYPESAFE_KEY_NAME]: "k" }) }));
    assert.equal(r.name, "typesafe/jev-latest");
    assert.equal(r.model.specificationVersion, "v4");
    assert.equal(typeof r.model.doDecide, "function");
  });

  it("'typesafe/<id>' keeps the id", async () => {
    const r = await withoutEnvKey(() => resolveEvaluationModel({ model: "typesafe/jev-2", secrets: secretsWith({ [TYPESAFE_KEY_NAME]: "k" }) }));
    assert.equal(r.name, "typesafe/jev-2");
  });

  it("'jev' without a key is an error naming the key", async () => {
    await withoutEnvKey(() => assert.rejects(resolveEvaluationModel({ model: "jev", secrets: secretsWith({}) }), new RegExp(TYPESAFE_KEY_NAME)));
  });

  it("no model named: Gemini Decision when a Google key is configured, over jev", async () => {
    const r = await withoutEnvKey(() =>
      resolveEvaluationModel({ secrets: secretsWith({ GOOGLE_API_KEY: "g", [TYPESAFE_KEY_NAME]: "k" }), fallback: { model: "haiku" } }),
    );
    assert.equal(r.name, DEFAULT_DECISION_MODEL);
    assert.equal(r.name, "google/gemini-decision-2");
  });

  it("no model named: Gemini Decision through the deployment's gateway, with no Google key here", async () => {
    const grant = async () => ({ apiKey: "vk", baseUrl: "https://gw.test" });
    const r = await withoutEnvKey(() => resolveEvaluationModel({ secrets: secretsWith({}), llmAuth: grant, auth: { kind: "step" }, fallback: { model: "haiku" } }));
    assert.equal(r.name, "google/gemini-decision-2");
  });

  it("no model named: not Gemini when the host's model list names no Google model", async () => {
    const secrets = secretsWith({ GOOGLE_API_KEY: "g", [TYPESAFE_KEY_NAME]: "k", STRUT_MODELS: JSON.stringify(["anthropic/claude-haiku-4-5"]) });
    const r = await withoutEnvKey(() => resolveEvaluationModel({ secrets, fallback: { model: "haiku" } }));
    assert.equal(r.name, "typesafe/jev-latest");
  });

  it("no model named and no Google: jev when its key is configured", async () => {
    const r = await withoutEnvKey(() => resolveEvaluationModel({ secrets: secretsWith({ [TYPESAFE_KEY_NAME]: "k" }), fallback: { model: "haiku" } }));
    assert.equal(r.name, "typesafe/jev-latest");
  });

  it("no model named, no Google and no jev key: the fallback language model, wrapped", async () => {
    const r = await withoutEnvKey(() => resolveEvaluationModel({ secrets: secretsWith({ ANTHROPIC_API_KEY: "k" }), fallback: { model: "haiku" } }));
    assert.match(r.name, /^anthropic\/claude-haiku/);
    assert.equal(r.model.provider, "anthropic.decision");
  });

  it("a named language model wins over a configured jev key", async () => {
    const r = await resolveEvaluationModel({ model: "haiku", secrets: secretsWith({ [TYPESAFE_KEY_NAME]: "k", ANTHROPIC_API_KEY: "k" }) });
    assert.match(r.name, /^anthropic\/claude-haiku/);
  });

  it("Gemini Decision is the Decisions API model, never a wrapped language model", async () => {
    for (const model of ["google/gemini-decision-2", "gemini-decision-2"]) {
      const r = await resolveEvaluationModel({ model, secrets: secretsWith({ GOOGLE_API_KEY: "k" }) });
      assert.equal(r.name, "google/gemini-decision-2");
      assert.deepEqual([r.provider, r.modelId], ["google", "gemini-decision-2"]);
    }
    // The native model: one POST to Gemini's Decisions API, never generateContent.
    const real = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (input: any) => {
      urls.push(String(input instanceof Request ? input.url : input));
      return new Response(JSON.stringify({ answers: { ok: { type: "noul", noul: 0.9 } }, usage: { total_input_tokens: 5, total_output_tokens: 0 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const r = await resolveEvaluationModel({ model: "google/gemini-decision-2", secrets: secretsWith({ GOOGLE_API_KEY: "k" }) });
      const out = await modelEvaluate(r.model)({ state: "s", questions: { ok: { type: "boolean", instructions: "ok?" } } });
      assert.deepEqual(out.answers.ok, { type: "boolean", probability: 0.9 });
    } finally {
      globalThis.fetch = real;
    }
    assert.deepEqual(urls, ["https://generativelanguage.googleapis.com/v1beta/decisions"]);
  });

  it("a model on a provider only the gateway has is still a language model", async () => {
    const grant = async () => ({ apiKey: "vk", baseUrl: "https://gw.test" });
    // A model the host lists (STRUT_MODELS) on a provider aieo does not know: stadeum's "Other".
    const secrets = secretsWith({ STRUT_MODELS: JSON.stringify(["acme/llama-4"]) });
    const r = await resolveEvaluationModel({ model: "acme/llama-4", secrets, llmAuth: grant, auth: { kind: "step" } });
    assert.equal(r.name, "acme/llama-4");
    assert.equal(r.model.provider, "acme.decision");
  });

  it("Gemini Decision without a Google key is an error naming it", async () => {
    const saved = process.env.GOOGLE_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    try {
      await assert.rejects(resolveEvaluationModel({ model: "google/gemini-decision-2", secrets: secretsWith({}) }), /GOOGLE_API_KEY/);
    } finally {
      if (saved !== undefined) process.env.GOOGLE_API_KEY = saved;
    }
  });
});

describe("evaluate: files beside the state", () => {
  const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const shot = { name: "shot.png", mediaType: "image/png", bytes: PNG };
  const pdf = { name: "spec.pdf", mediaType: "application/pdf", bytes: Buffer.from("%PDF-1.7\n") };
  const notes = { name: "notes.md", mediaType: "text/markdown", bytes: Buffer.from("# Checkout\nCards fail on retry.") };
  const blob = { name: "dump.bin", mediaType: "application/octet-stream", bytes: Buffer.from([0, 1, 2, 0, 255]) };

  it("a media list takes a type or a whole family", () => {
    assert.ok(takesMedia(["image/*"], "image/webp"));
    assert.ok(takesMedia(["image/png"], "image/png"));
    assert.ok(!takesMedia(["image/png", "image/jpeg"], "image/gif"));
    assert.ok(!takesMedia(["image/*"], "application/pdf"));
  });

  it("each file named, then shown as a file the model takes, as text, or named as unseen", async () => {
    const { parts, unseen } = await decisionParts([shot, pdf, notes, blob], ["image/png"]);
    assert.deepEqual(parts.map((p) => p.type), ["text", "file", "text"]);
    assert.match((parts[0] as any).text, /^\[attachment\] shot\.png \(image\/png\)$/);
    assert.equal((parts[1] as any).mediaType, "image/png");
    assert.match((parts[2] as any).text, /notes\.md[\s\S]*Cards fail on retry/);
    assert.deepEqual(unseen, [
      { name: "spec.pdf", mediaType: "application/pdf" },
      { name: "dump.bin", mediaType: "application/octet-stream" },
    ]);
    // A model that takes PDFs sees it.
    assert.equal((await decisionParts([pdf], ["application/pdf"])).parts[1]!.type, "file");
  });

  it("the state as the SDK reads it: a list is ONE JSON value, never parts", () => {
    assert.equal(decisionState("text"), "text");
    assert.deepEqual(decisionState({ a: 1 }), { a: 1 });
    assert.deepEqual(decisionState([{ title: "a" }, { title: "b" }]), [{ type: "json", value: [{ title: "a" }, { title: "b" }] }]);
    const file = { type: "file" as const, data: PNG, mediaType: "image/png" };
    assert.deepEqual(decisionState("why?", [file]), [{ type: "text", text: "why?" }, file]);
    assert.deepEqual(decisionState({ goal: "g" }, [file]), [{ type: "json", value: { goal: "g" } }, file]);
  });

  it("every call shows the model the parts after its state", async () => {
    const seen = { calls: 0 } as { calls: number; state?: any };
    const evaluate = modelEvaluate(fakeEvaluationModel({ relevant_c0: { type: "boolean", probability: 0.9 } }, seen), {
      parts: [{ type: "file", data: PNG, mediaType: "image/png" }],
    });
    for (let i = 0; i < 2; i++) await evaluate({ state: { goal: "g" }, questions: { relevant_c0: QUESTIONS.relevant_c0 } });
    assert.equal(seen.calls, 2);
    assert.deepEqual(seen.state.map((p: any) => p.type), ["json", "file"]);
    assert.equal(seen.state[1].mediaType, "image/png");
  });

  it("each route says which files its model takes", async () => {
    const secrets = { get: async (k: string) => ({ GOOGLE_API_KEY: "g", ANTHROPIC_API_KEY: "a", [TYPESAFE_KEY_NAME]: "t" } as Record<string, string>)[k] };
    const direct = await resolveEvaluationModel({ model: "google/gemini-decision-2", secrets });
    assert.ok(takesMedia(direct.media, "application/pdf") && takesMedia(direct.media, "video/mp4") && takesMedia(direct.media, "image/png"));
    const grant = async () => ({ apiKey: "vk", baseUrl: "https://gw.test" });
    const routed = await resolveEvaluationModel({ model: "google/gemini-decision-2", secrets, llmAuth: grant, auth: { kind: "step" } });
    assert.deepEqual(routed.media, ["image/png", "image/jpeg", "image/webp", "image/gif"]);
    assert.deepEqual((await resolveEvaluationModel({ model: "jev", secrets })).media, ["image/png", "image/jpeg"]);
    assert.ok(!takesMedia((await resolveEvaluationModel({ model: "haiku", secrets })).media, "application/pdf"));
  });
});

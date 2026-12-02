import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { findProviderRecord, parseProviderRecords, recordModel } from "./records.js";
import { resolveModel } from "./resolve.js";

const mistral = { id: "mistral", apiStyle: "openai", baseUrl: "https://api.mistral.ai/v1/", apiKey: " k " };

describe("provider records", () => {
  it("parses and normalizes", () => {
    const [r] = parseProviderRecords(JSON.stringify([mistral]));
    assert.deepEqual(r, { id: "mistral", apiStyle: "openai", apiKey: "k", baseUrl: "https://api.mistral.ai/v1" });
    assert.deepEqual(parseProviderRecords(undefined), []);
  });

  it("refuses malformed records, naming them", () => {
    assert.throws(() => parseProviderRecords(JSON.stringify([{ ...mistral, apiStyle: "soap" }])), /mistral: apiStyle/);
    assert.throws(() => parseProviderRecords(JSON.stringify([{ ...mistral, apiKey: "" }])), /apiKey is required/);
    assert.throws(() => parseProviderRecords(JSON.stringify([{ ...mistral, id: "Bad Id" }])), /id must be/);
    assert.throws(() => parseProviderRecords(JSON.stringify([mistral, mistral])), /duplicate/);
  });

  it("refuses a built-in provider's id: a record adds a provider, never replaces one", () => {
    assert.throws(
      () => parseProviderRecords(JSON.stringify([{ ...mistral, id: "anthropic" }])),
      /"anthropic" is a built-in provider; set ANTHROPIC_API_KEY/,
    );
  });

  it("finds the record a name or provider hint names", () => {
    const records = parseProviderRecords(JSON.stringify([mistral]));
    assert.equal(findProviderRecord(records, "mistral/large")?.modelId, "large");
    assert.equal(findProviderRecord(records, "org/model", "mistral")?.modelId, "org/model");
    assert.equal(findProviderRecord(records, "anthropic/x"), undefined);
    assert.throws(() => findProviderRecord(records, "mistral/"), /needs a model/);
  });

  it("builds a model of the record's style", () => {
    const m = recordModel({ id: "x", apiStyle: "openai", apiKey: "k", baseUrl: "https://h/v1" }, "m") as { modelId: string };
    assert.equal(m.modelId, "m");
  });

  it("resolves an added provider with no env key", async () => {
    const providers = parseProviderRecords(JSON.stringify([mistral]));
    const a = await resolveModel({ model: "mistral/mistral-large-latest", providers });
    assert.equal(a.name, "mistral/mistral-large-latest");
    assert.equal(a.provider, "mistral");
    assert.equal(a.apiKey, "k");
    assert.equal(a.contextLimit, 128_000);
    // Hosts refuse a max_tokens above the model's own: 12,288 unless the record says.
    assert.equal(a.maxOutputTokens, 12_288);
  });

  it("bounds a record's call like any model's: a host that never answers times out", async () => {
    const server = createServer(() => {}); // accepts, never responds
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const { port } = server.address() as AddressInfo;
      const providers = parseProviderRecords(JSON.stringify([{ ...mistral, baseUrl: `http://127.0.0.1:${port}/v1` }]));
      const { model } = await resolveModel({ model: "mistral/m", providers, timeoutMs: 50 });
      const call = (model as any).doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] });
      const hung = new Promise((_, fail) => setTimeout(() => fail(new Error("no timeout: the call hung")), 5_000).unref());
      await assert.rejects(Promise.race([call, hung]), (err: Error) => !/the call hung/.test(err.message));
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("takes the output cap from the record when it has one", async () => {
    const providers = parseProviderRecords(JSON.stringify([{ ...mistral, maxOutputTokens: 4096 }]));
    assert.equal(providers[0].maxOutputTokens, 4096);
    assert.equal((await resolveModel({ model: "mistral/m", providers })).maxOutputTokens, 4096);
    assert.equal(parseProviderRecords(JSON.stringify([{ ...mistral, maxOutputTokens: -1 }]))[0].maxOutputTokens, undefined);
  });
});

import assert from "node:assert/strict";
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

  it("resolves an added provider with no env key, and overrides a built-in's endpoint", async () => {
    const providers = parseProviderRecords(JSON.stringify([mistral, { id: "openai", apiStyle: "openai", apiKey: "k2", baseUrl: "https://proxy/v1" }]));
    const a = await resolveModel({ model: "mistral/mistral-large-latest", providers });
    assert.equal(a.name, "mistral/mistral-large-latest");
    assert.equal(a.provider, "mistral");
    const b = await resolveModel({ model: "openai/gpt-5", providers });
    assert.equal(b.apiKey, "k2");
    // Every record, a built-in id included, defaults to 12,288 (hosts refuse a max_tokens above the model's own).
    assert.equal(a.maxOutputTokens, 12_288);
    assert.equal(b.maxOutputTokens, 12_288);
  });

  it("takes the output cap from the record when it has one", async () => {
    const providers = parseProviderRecords(JSON.stringify([{ ...mistral, maxOutputTokens: 4096 }]));
    assert.equal(providers[0].maxOutputTokens, 4096);
    assert.equal((await resolveModel({ model: "mistral/m", providers })).maxOutputTokens, 4096);
    assert.equal(parseProviderRecords(JSON.stringify([{ ...mistral, maxOutputTokens: -1 }]))[0].maxOutputTokens, undefined);
  });
});

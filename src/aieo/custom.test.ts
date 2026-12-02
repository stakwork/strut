import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { API_KEY_ENV, BASE_URL_ENV, getModel, getProviderForModel } from "./provider.js";

describe("custom provider (any OpenAI-compatible endpoint)", () => {
  it("is named by prefix and reads its key and endpoint from CUSTOM_*", () => {
    assert.equal(getProviderForModel("custom/mistral-large-latest"), "custom");
    assert.equal(API_KEY_ENV.custom, "CUSTOM_API_KEY");
    assert.equal(BASE_URL_ENV.custom, "CUSTOM_BASE_URL");
  });

  it("builds a model for the given endpoint", () => {
    const model = getModel("custom", { apiKey: "k", modelName: "custom/mistral-large-latest", endpoint: "https://api.mistral.ai/v1" });
    assert.equal((model as { modelId: string }).modelId, "mistral-large-latest");
  });

  it("refuses without an endpoint", () => {
    assert.throws(() => getModel("custom", { apiKey: "k", modelName: "custom/x" }), /needs an endpoint/);
  });
});

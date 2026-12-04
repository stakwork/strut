import { test } from "node:test";
import assert from "node:assert/strict";
import { isNetworkError, networkRetryDelay, retryNetworkOnly } from "./network-error.js";

test("timeouts and dropped connections are network errors", () => {
  assert.equal(isNetworkError(Object.assign(new Error("Request timed out"), { code: -32001 })), true);
  assert.equal(isNetworkError(new Error("Request timed out")), true);
  assert.equal(isNetworkError(new TypeError("Failed to fetch")), true);
  assert.equal(isNetworkError(new Error("MCP error -32000: Connection closed")), true);
});

test("a real answer is not", () => {
  assert.equal(isNetworkError(new Error("not_found: no such run")), false);
  assert.equal(retryNetworkOnly(0, new Error("forbidden")), false);
  assert.equal(retryNetworkOnly(3, new Error("Request timed out")), true);
});

test("backoff is capped", () => {
  assert.equal(networkRetryDelay(0), 1_000);
  assert.equal(networkRetryDelay(50), 30_000);
});

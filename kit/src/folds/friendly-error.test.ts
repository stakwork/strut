import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { friendlyError } from "./friendly-error.js";

describe("friendlyError", () => {
  it("formats the Bifrost/Gemini 503 UNAVAILABLE high-demand error cleanly without raw JSON", () => {
    const raw =
      'agent failed after 0 step(s) on google/gemini-4-neon through the gateway: Failed after 3 attempts. Last error: AI_APICallError: This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later. (HTTP 503: {"is_bifrost_error":false,"status_code":503,"error":{"type":"UNAVAILABLE","code":"503","message":"This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later."},"extra_fields":{"routing_info":{"provider":"gemini","model":"gemini-4-neon","key":"gemini-key-1","requested_provider":"gemini","requested_model":"gemini-4-neon"},"provider":"gemini","original_model_requested":"gemini-4-neon","resolved_model_used":"gemini-4-neon","request_type":"chat_completion_stream","latency":500}})';

    const res = friendlyError(raw);
    assert.ok(res);
    assert.equal(res.kind, "overloaded");
    assert.equal(res.retryable, true);
    assert.equal(res.title, "Model temporarily unavailable");
    assert.equal(res.model, "google/gemini-4-neon");
    assert.equal(res.statusCode, 503);
    assert.equal(res.attempts, 3);
    assert.match(res.message, /google\/gemini-4-neon/);
    assert.match(res.message, /high demand/i);
    assert.ok(!res.message.includes("is_bifrost_error"));
    assert.ok(!res.message.includes("AI_APICallError"));
    assert.equal(res.raw, raw);
  });

  it("handles Anthropic 529 overloaded_error", () => {
    const raw =
      'agent failed after 2 step(s) on anthropic/claude-sonnet-4-5: Failed after 3 attempts. Last error: Overloaded (HTTP 529: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}})';
    const res = friendlyError(raw);
    assert.ok(res);
    assert.equal(res.kind, "overloaded");
    assert.equal(res.retryable, true);
    assert.equal(res.model, "anthropic/claude-sonnet-4-5");
    assert.equal(res.statusCode, 529);
    assert.equal(res.attempts, 3);
    assert.match(res.message, /temporarily overloaded/i);
  });

  it("handles 429 rate limit / RESOURCE_EXHAUSTED errors", () => {
    const raw =
      'agent failed after 1 step(s) on openai/gpt-5 through the gateway: Failed after 3 attempts. Last error: AI_APICallError: Rate limit reached (HTTP 429: {"error":{"type":"rate_limit_error","message":"Rate limit reached"}})';
    const res = friendlyError(raw);
    assert.ok(res);
    assert.equal(res.kind, "rate_limit");
    assert.equal(res.retryable, true);
    assert.equal(res.title, "Rate limit reached");
    assert.equal(res.model, "openai/gpt-5");
    assert.equal(res.statusCode, 429);
    assert.match(res.message, /rate-limiting/i);
  });

  it("handles gateway idle timeouts distinctly", () => {
    const raw =
      "agent failed after 12 step(s) on google/gemini-4-neon through the gateway: " +
      "the gateway closed the stream: the model sent no output within its idle window " +
      "(often one very large tool call, such as a whole file written at once); not retried (HTTP 500: stream idle timeout)";
    const res = friendlyError(raw);
    assert.ok(res);
    assert.equal(res.kind, "timeout");
    assert.equal(res.retryable, true);
    assert.equal(res.title, "Response timed out");
    assert.equal(res.model, "google/gemini-4-neon");
    assert.match(res.message, /paused too long/i);
  });

  it("handles connection timeouts and socket drops", () => {
    const raw = "agent failed after 1 step(s) on anthropic/claude-opus-4-5: fetch failed: ECONNRESET";
    const res = friendlyError(raw);
    assert.ok(res);
    assert.equal(res.kind, "timeout");
    assert.equal(res.retryable, true);
    assert.equal(res.title, "Connection timed out");
    assert.equal(res.model, "anthropic/claude-opus-4-5");
  });

  it("handles 502 Bad Gateway and 504 Gateway Timeout", () => {
    const badGw = "agent failed after 0 step(s) on openai/gpt-5: Bad Gateway (HTTP 502: <html>502</html>)";
    const res502 = friendlyError(badGw);
    assert.ok(res502);
    assert.equal(res502.kind, "upstream");
    assert.equal(res502.retryable, true);
    assert.equal(res502.title, "Temporary service error");
    assert.equal(res502.statusCode, 502);

    const gwTimeout = "agent failed after 0 step(s): Gateway Timeout (HTTP 504)";
    const res504 = friendlyError(gwTimeout);
    assert.ok(res504);
    assert.equal(res504.kind, "upstream");
    assert.equal(res504.retryable, true);
    assert.equal(res504.title, "Gateway timeout");
    assert.equal(res504.statusCode, 504);
  });

  it("strips raw JSON on non-transient API errors and marks them non-retryable", () => {
    const tooLong =
      'agent failed after 3 step(s): prompt is too long (HTTP 400: {"type":"error","error":{"message":"prompt is too long"}})';
    const res400 = friendlyError(tooLong);
    assert.ok(res400);
    assert.equal(res400.kind, "api");
    assert.equal(res400.retryable, false);
    assert.equal(res400.title, "Message too long for model");
    assert.equal(res400.message, "prompt is too long");
    assert.equal(res400.statusCode, 400);

    const exhausted =
      "agent failed after 0 step(s): Mothership authorization for u1 is exhausted (HTTP 402: spent)";
    const res402 = friendlyError(exhausted);
    assert.ok(res402);
    assert.equal(res402.kind, "api");
    assert.equal(res402.retryable, false);
    assert.equal(res402.title, "Model credit limit reached");
    assert.equal(res402.statusCode, 402);
  });

  it("returns null for empty errors, coding-agent sign_in refusals, and plain short errors", () => {
    assert.equal(friendlyError(undefined), null);
    assert.equal(friendlyError(""), null);
    assert.equal(friendlyError("   "), null);
    assert.equal(
      friendlyError("sign_in: Claude Code is not signed in. Run `claude auth login` in a terminal, then try again."),
      null,
    );
    assert.equal(friendlyError("disk full"), null);
    assert.equal(friendlyError("Input validation failed"), null);
  });
});

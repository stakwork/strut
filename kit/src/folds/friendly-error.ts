/**
 * Turn raw agent/model/gateway failure strings (such as `streamError`'s
 * `agent failed after N step(s) on <model>: ... (HTTP 503: {...})`) into a
 * structured, user-friendly description while keeping the original text for
 * expandable technical details.
 *
 * Returns `null` for plain, already-readable errors (or coding-agent sign-in
 * refusals, which have their own card) so callers can fall back to showing the
 * message as-is.
 */

export type FriendlyErrorKind = "overloaded" | "rate_limit" | "timeout" | "upstream" | "api";

export interface FriendlyError {
  kind: FriendlyErrorKind;
  /** Short plain-language heading for the error card. */
  title: string;
  /** Plain-language explanation and suggested next step, without raw JSON. */
  message: string;
  /** True when the failure is temporary and retrying is likely to succeed. */
  retryable: boolean;
  /** Model identifier extracted from the error, when present (e.g. "google/gemini-4-neon"). */
  model?: string;
  /** HTTP status code extracted from the error, when present (e.g. 503). */
  statusCode?: number;
  /** Number of attempts reported by the SDK ("Failed after N attempts"), when present. */
  attempts?: number;
  /** Original raw error text, kept for expandable technical details. */
  raw: string;
}

const MAX_INNER_MESSAGE = 240;

function extractModel(raw: string): string | undefined {
  const fromAgent = /\bagent failed after \d+ step\(s\) on ([^:\n]+?)(?: through the gateway)?:/i.exec(raw);
  if (fromAgent?.[1]) return fromAgent[1].trim();
  const fromResolved = /"(?:resolved_model_used|original_model_requested)"\s*:\s*"([^"]+)"/.exec(raw);
  if (fromResolved?.[1]) return fromResolved[1].trim();
  return undefined;
}

function extractStatusCode(raw: string): number | undefined {
  const fromHttp = /\(HTTP\s+(\d{3})\b/i.exec(raw) ?? /\bHTTP\s+(\d{3})\b/i.exec(raw);
  if (fromHttp?.[1]) return Number(fromHttp[1]);
  const fromJson = /"status_code"\s*:\s*(\d{3})\b/.exec(raw);
  if (fromJson?.[1]) return Number(fromJson[1]);
  return undefined;
}

function extractAttempts(raw: string): number | undefined {
  const m = /\bFailed after (\d+) attempts?\b/i.exec(raw);
  if (!m?.[1]) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 1 ? n : undefined;
}

/** Pull a clean human sentence out of a raw agent/SDK/JSON error when possible. */
function extractInnerMessage(raw: string): string | undefined {
  let s = raw.trim();
  s = s.replace(/^agent failed after \d+ step\(s\)(?:\s+on\s+[^:\n]+)?:\s*/i, "");
  s = s.replace(/^Failed after \d+ attempts?\.\s*Last error:\s*/i, "");
  s = s.replace(/^(?:AI_RetryError|AI_APICallError|APICallError|RetryError):\s*/i, "");
  const httpIdx = s.search(/\s*\(HTTP\s+\d{3}\b/i);
  if (httpIdx !== -1) s = s.slice(0, httpIdx);
  s = s.trim();

  // If the remaining text is a JSON object, read its `.error.message` or `.message`.
  if (s.startsWith("{")) {
    try {
      const parsed = JSON.parse(s) as { message?: unknown; error?: { message?: unknown } | unknown };
      const msg =
        (parsed.error && typeof parsed.error === "object" && typeof (parsed.error as { message?: unknown }).message === "string"
          ? (parsed.error as { message: string }).message
          : typeof parsed.message === "string"
            ? parsed.message
            : undefined);
      s = msg ? msg.trim() : "";
    } catch {
      const m = /"message"\s*:\s*"((?:[^"\\]|\\.)+)"/.exec(s);
      s = m?.[1] ? m[1].replace(/\\"/g, '"').trim() : "";
    }
  }

  if (!s || s.startsWith("{") || s.startsWith("[")) return undefined;
  return s.length > MAX_INNER_MESSAGE ? `${s.slice(0, MAX_INNER_MESSAGE - 1).trimEnd()}…` : s;
}

function looksLikeApiDump(raw: string): boolean {
  return (
    /^agent failed after \d+ step\(s\)/i.test(raw) ||
    /\b(?:AI_APICallError|AI_RetryError|APICallError)\b/.test(raw) ||
    /\(HTTP\s+\d{3}:\s*\{/i.test(raw)
  );
}

/**
 * Classify and humanize a raw error string. Returns `null` when the error is
 * empty, a coding-agent `sign_in:` refusal, or a plain short error that needs
 * no reformatting.
 */
export function friendlyError(raw: string | undefined): FriendlyError | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Coding-agent sign-in refusals have their own dedicated card (`SignInCard`).
  if (/\bsign_in: /.test(trimmed)) return null;

  const model = extractModel(trimmed);
  const statusCode = extractStatusCode(trimmed);
  const attempts = extractAttempts(trimmed);
  const meta = {
    ...(model ? { model } : {}),
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(attempts !== undefined ? { attempts } : {}),
    raw: trimmed,
  };

  // 1. High demand / overloaded / service unavailable (503, 529, UNAVAILABLE, overloaded_error)
  if (
    statusCode === 503 ||
    statusCode === 529 ||
    /\b(?:UNAVAILABLE|overloaded_error|service_unavailable|high demand|temporarily overloaded|currently overloaded|model is overloaded|capacity(?:\s+exceeded|\s+reached)?)\b/i.test(trimmed)
  ) {
    const who = model ?? "The AI model";
    const highDemand = /high demand/i.test(trimmed);
    return {
      kind: "overloaded",
      title: "Model temporarily unavailable",
      message: highDemand
        ? `${who} is currently experiencing high demand. Spikes in demand are usually temporary — try again in a moment, or switch to another model.`
        : `${who} is temporarily overloaded or unavailable. This is usually brief — try again in a moment, or switch to another model.`,
      retryable: true,
      ...meta,
    };
  }

  // 2. Rate limits / quota (429, RESOURCE_EXHAUSTED, rate_limit_error)
  if (
    statusCode === 429 ||
    /\b(?:RESOURCE_EXHAUSTED|rate_limit_error|rate[_\s-]?limit(?:ed|ing)?|too many requests|quota exceeded|tokens per minute|requests per minute)\b/i.test(trimmed)
  ) {
    const who = model ?? "The AI service";
    return {
      kind: "rate_limit",
      title: "Rate limit reached",
      message: `${who} is temporarily rate-limiting requests. Wait a moment and try again, or switch to another model.`,
      retryable: true,
      ...meta,
    };
  }

  // 3. Timeouts, stream idle timeouts, and dropped connections (408, ETIMEDOUT, ECONNRESET, ...)
  const idleTimeout = /stream idle timeout|the gateway closed the stream/i.test(trimmed);
  const gatewayTimeout = statusCode === 504 || /\bgateway timeout\b/i.test(trimmed);
  if (
    !gatewayTimeout &&
    (idleTimeout ||
      statusCode === 408 ||
      /\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|UND_ERR_SOCKET|socket hang up|premature close|timed\s+out|request\s+timeout|network error|fetch failed|connection (?:reset|closed|refused|dropped|lost))\b/i.test(trimmed))
  ) {
    if (idleTimeout) {
      return {
        kind: "timeout",
        title: "Response timed out",
        message: `${model ?? "The model"} paused too long without sending output and the connection was closed. Try again — if this keeps happening, breaking the task into smaller steps can help.`,
        retryable: true,
        ...meta,
      };
    }
    return {
      kind: "timeout",
      title: "Connection timed out",
      message: `The connection to ${model ?? "the AI service"} timed out or was interrupted. This is usually temporary — try again in a moment.`,
      retryable: true,
      ...meta,
    };
  }

  // 4. Transient gateway / upstream 5xx errors (502, 504, 500, bad gateway, gateway timeout)
  if (
    (statusCode !== undefined && statusCode >= 500 && statusCode < 600) ||
    /\b(?:bad gateway|gateway timeout|internal[_\s]+server[_\s]+error|api_error|upstream (?:error|timeout|unavailable))\b/i.test(trimmed)
  ) {
    const isGatewayTimeout = statusCode === 504 || /gateway timeout/i.test(trimmed);
    const who = model ?? "The AI service";
    return {
      kind: "upstream",
      title: isGatewayTimeout ? "Gateway timeout" : "Temporary service error",
      message: `${who} returned a temporary error${statusCode ? ` (HTTP ${statusCode})` : ""}. This usually resolves on its own — try again in a moment.`,
      retryable: true,
      ...meta,
    };
  }

  // 5. Non-transient raw API / agent dumps (400, 401, 402, 403, etc.) — strip raw JSON noise
  if (looksLikeApiDump(trimmed)) {
    let title = "Model request failed";
    if (statusCode === 402 || /\b(?:exhausted|insufficient[_\s]+(?:credit|funds|balance)|billing)\b/i.test(trimmed)) {
      title = "Model credit limit reached";
    } else if (statusCode === 401 || statusCode === 403) {
      title = "Model authentication error";
    } else if (/prompt is too long|context[_\s-]?length|maximum context|too many tokens/i.test(trimmed)) {
      title = "Message too long for model";
    }
    const inner = extractInnerMessage(trimmed);
    return {
      kind: "api",
      title,
      message: inner ?? `The request to ${model ?? "the AI model"} failed${statusCode ? ` (HTTP ${statusCode})` : ""}.`,
      retryable: false,
      ...meta,
    };
  }

  return null;
}

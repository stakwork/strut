/** Is this failure the network's, not the server's answer? A request that
 *  timed out, a connection that dropped, a browser gone offline. Such a
 *  failure says nothing about the data, so a read that hits one is asked
 *  again, quietly, instead of showing an error. */
export function isNetworkError(err: unknown): boolean {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: unknown; code?: unknown; message?: unknown };
  // MCP: -32001 RequestTimeout, -32000 ConnectionClosed.
  if (e.code === -32001 || e.code === -32000) return true;
  if (e.name === "TimeoutError" || e.name === "AbortError") return true;
  const msg = typeof e.message === "string" ? e.message : "";
  return /timed out|timeout|failed to fetch|load failed|networkerror|network request failed|network error|connection closed|offline|err_internet_disconnected/i.test(msg);
}

/** react-query's `retry` for reads: a network failure is tried again for as
 *  long as it lasts (the previous data stays, `error` stays null, the query
 *  stays fetching), anything else — a real answer — fails at once. */
export function retryNetworkOnly(_failureCount: number, err: unknown): boolean {
  return isNetworkError(err);
}

/** Backoff between those retries: 1 s doubling to 30 s. A browser coming
 *  back online also resumes paused queries at once (`refetchOnReconnect`). */
export function networkRetryDelay(failureCount: number): number {
  return Math.min(30_000, 1_000 * 2 ** Math.min(failureCount, 5));
}

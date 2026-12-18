// ── The load-test banner (plans/scale-tests.md item 5) ─────────────────────
//
// While a load test is live, the box's admins see one line: "Load test
// running until 14:05", the latest live test's end in local time. It reads
// `GET /tests`, which answers an admin alone; a test past `until` is not
// live, so the line goes at `until` without waiting for the next read.

/** What the line needs of a test (`GET /tests`'s `until`). */
export interface TestEnd {
  until: string;
}

/** The latest end of the tests live at `now`, in ms; null when none is. */
export function liveUntil(tests: readonly TestEnd[], now: number): number | null {
  let end: number | null = null;
  for (const t of tests) {
    const at = Date.parse(t.until);
    if (at > now && (end === null || at > end)) end = at;
  }
  return end;
}

/** The banner's line, or null when no test is live at `now`. */
export function testBannerLine(tests: readonly TestEnd[], now: number): string | null {
  const end = liveUntil(tests, now);
  if (end === null) return null;
  const d = new Date(end);
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return `Load test running until ${hhmm}`;
}

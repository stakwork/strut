import { useEffect, useState } from "preact/hooks";
import * as api from "../api";
import { liveUntil, testBannerLine } from "../test-banner";

/** How often the banner reads `GET /tests`. */
const POLL_MS = 30_000;

/** "Load test running until 14:05" while a load test is live on this box
 *  (../test-banner). Shown to an admin alone: `GET /tests` answers nobody
 *  else. Gone at `until`, or at the next read after a test is deleted. */
export function TestBanner() {
  const [tests, setTests] = useState<api.LoadTest[]>([]);
  const [, setEnded] = useState(0);
  useEffect(() => {
    let live = true;
    // Refused (not an admin): asked no more.
    const read = () =>
      void api.listTests().then((t) => {
        if (!live) return;
        if (t === null) clearInterval(timer);
        setTests(t ?? []);
      }, () => {});
    const timer = setInterval(read, POLL_MS);
    read();
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, []);
  // Drawn again at `until`, so the line goes without waiting for a read.
  useEffect(() => {
    const end = liveUntil(tests, Date.now());
    if (end === null) return;
    const timer = setTimeout(() => setEnded(end), end - Date.now() + 50);
    return () => clearTimeout(timer);
  }, [tests]);
  const line = testBannerLine(tests, Date.now());
  return line ? <span class="test-banner" role="status">{line}</span> : null;
}

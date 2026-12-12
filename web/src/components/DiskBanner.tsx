import { useEffect, useState } from "preact/hooks";
import * as api from "../api";
import { lowLine } from "../disk";

// ── Disk banner ────────────────────────────────────────────────────────────
// Rendered for an admin only (app.tsx: GET /disk answers no one else). Shown
// while free space is below the threshold; not dismissible, it goes when the
// space is back. Re-reads every minute, and when the Disk page closes.

export function DiskBanner(props: { onOpen: () => void; refreshKey?: number }) {
  const [low, setLow] = useState<api.DiskUsage | null>(null);
  useEffect(() => {
    let live = true;
    const read = () => api.diskState().then((s) => live && setLow(s?.low ? s.usage : null)).catch(() => {});
    void read();
    const t = setInterval(read, 60_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [props.refreshKey]);
  if (!low) return null;
  return (
    <div class="disk-banner" role="alert">
      <strong>{lowLine(low)}</strong>
      <button class="btn" onClick={props.onOpen}>Disk</button>
    </div>
  );
}

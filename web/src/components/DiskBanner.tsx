import { useEffect, useState } from "preact/hooks";
import * as api from "../api";
import { GROW_VOLUME_STEPS, alertLine } from "../disk";

// ── Disk banner ────────────────────────────────────────────────────────────
// Shown to an admin only (GET /disk is refused to anyone else, so a member
// sees nothing) while the server's disk alert is raised. Not dismissible: it
// goes when a server check sees the space recovered. Polls the alert.

export function DiskBanner(props: { onOpen: () => void; refreshKey?: number }) {
  const [alert, setAlert] = useState<api.DiskAlert | null>(null);
  useEffect(() => {
    let live = true;
    const read = () => api.diskState().then((s) => live && setAlert(s?.alert ?? null)).catch(() => {});
    void read();
    const t = setInterval(read, 60_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [props.refreshKey]);
  if (!alert) return null;
  return (
    <div class="disk-banner" role="alert">
      <div>
        <strong>{alertLine(alert)}</strong> Low since {new Date(alert.since).toLocaleString()}. Grow the volume:
        <ol>{GROW_VOLUME_STEPS.map((s) => <li key={s}>{s}</li>)}</ol>
      </div>
      <button class="btn" onClick={props.onOpen}>Disk settings</button>
    </div>
  );
}

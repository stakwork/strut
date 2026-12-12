import { useEffect, useState } from "preact/hooks";
import * as api from "../api";
import { AREA_LABELS, fmtBytes } from "../disk";

// ── Disk dialog ────────────────────────────────────────────────────────────
// The admin's disk page (src/disk.ts): free space, what takes it, and the
// threshold below which the banner shows. Nothing here deletes.

const num = (v: string): number | undefined => (v.trim() === "" || Number.isNaN(Number(v)) ? undefined : Number(v));

export function DiskDialog(props: { onClose: () => void }) {
  const [state, setState] = useState<api.DiskState | null>(null);
  const [form, setForm] = useState<api.DiskSettings | null>(null);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    try {
      const s = await api.diskState();
      if (!s) return setError("Only an admin can see this.");
      setState(s);
      setForm((f) => f ?? s.settings);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  useEffect(() => void load(), []);

  const save = async () => {
    if (!form) return;
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      setForm(await api.putDiskSettings(form));
      setSaved(true);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const u = state?.usage;
  const sizes = state?.sizes;

  return (
    <div class="dialog-backdrop" onClick={(e) => e.target === e.currentTarget && props.onClose()}>
      <div class="dialog settings-dialog disk-dialog">
        <div class="dialog-title">Disk</div>
        {error && <div class="dialog-hint disk-error" role="alert">{error}</div>}
        {u && (
          <div class="dialog-hint">
            {fmtBytes(u.freeBytes)} free of {fmtBytes(u.totalBytes)} ({u.freePct.toFixed(1)}%){state?.low ? ": low" : ""}.
          </div>
        )}

        {sizes && (
          <>
            <div class="settings-section-title">What takes the space</div>
            <table class="disk-table">
              <tbody>
                {(Object.keys(AREA_LABELS) as api.DiskArea[]).map((a) => (
                  <tr key={a}>
                    <td>{AREA_LABELS[a]}</td>
                    <td>{sizes.bytes[a] === undefined ? "measuring…" : fmtBytes(sizes.bytes[a]!)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {sizes.measuredAt && <div class="dialog-hint">Measured {new Date(sizes.measuredAt).toLocaleString()}</div>}
          </>
        )}

        {form && (
          <>
            <div class="settings-section-title">Warn when</div>
            <div class="disk-row">
              <label>Free space is below <input type="number" min="0" max="100" value={form.minFreePct} onInput={(e) => setForm({ ...form, minFreePct: num(e.currentTarget.value) ?? form.minFreePct })} /> %</label>
              <label>or below <input type="number" min="0" placeholder="off" value={form.minFreeGB ?? ""} onInput={(e) => setForm({ ...form, minFreeGB: num(e.currentTarget.value) ?? null })} /> GB</label>
            </div>
            {saved && <div class="dialog-hint">Saved.</div>}
          </>
        )}

        <div class="dialog-actions">
          <button class="btn" onClick={props.onClose}>Close</button>
          {form && <button class="btn btn-primary" disabled={busy} onClick={save}>Save</button>}
        </div>
      </div>
    </div>
  );
}

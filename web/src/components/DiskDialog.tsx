import { useEffect, useState } from "preact/hooks";
import * as api from "../api";
import { fmtBytes, sweepOffNote } from "../disk";

// ── Disk dialog ────────────────────────────────────────────────────────────
// The admin's page for the disk guard (src/disk.ts): usage by category, the
// threshold and mode, per-category retention, Preview / Sweep now and the audit.

const num = (v: string): number | undefined => (v.trim() === "" || Number.isNaN(Number(v)) ? undefined : Number(v));

export function DiskDialog(props: { onClose: () => void }) {
  const [state, setState] = useState<api.DiskState | null>(null);
  const [form, setForm] = useState<api.DiskSettings | null>(null);
  const [audit, setAudit] = useState<api.DiskSweep[]>([]);
  const [sweep, setSweep] = useState<api.DiskSweep | null>(null);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const load = async () => {
    try {
      const s = await api.diskState();
      if (!s) return setError("The disk guard is an admin's.");
      setState(s);
      setForm((f) => f ?? s.settings);
      setAudit(await api.diskAudit());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  useEffect(() => void load(), []);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError("");
    setNote("");
    try {
      await fn();
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      setError(sweepOffNote(m) ?? m);
    } finally {
      setBusy(false);
    }
  };
  const save = () => run(async () => {
    if (!form) return;
    setForm(await api.putDiskSettings(form));
    setNote("Saved.");
    await load();
  });
  const doSweep = (dryRun: boolean) => run(async () => {
    setSweep(await api.diskSweep(dryRun));
    await load();
  });

  const setCat = (c: api.DiskCategory, patch: Partial<api.DiskCategorySettings>) =>
    form && setForm({ ...form, categories: { ...form.categories, [c]: { ...form.categories[c], ...patch } } });
  const u = state?.usage;

  return (
    <div class="dialog-backdrop" onClick={(e) => e.target === e.currentTarget && props.onClose()}>
      <div class="dialog settings-dialog disk-dialog">
        <div class="dialog-title">Disk</div>
        {error && <div class="dialog-hint disk-error" role="alert">{error}</div>}
        {note && <div class="dialog-hint">{note}</div>}
        {u && (
          <div class="dialog-hint">
            {fmtBytes(u.freeBytes)} free of {fmtBytes(u.totalBytes)} ({u.freePct.toFixed(1)}%).
            {state?.alert ? " Alert raised." : " No alert."}
          </div>
        )}

        {form && state && (
          <>
            <div class="settings-section-title">Threshold and mode</div>
            <div class="disk-row">
              <label>Alert below free % <input type="number" min="0" max="100" value={form.minFreePct} onInput={(e) => setForm({ ...form, minFreePct: num(e.currentTarget.value) ?? form.minFreePct })} /></label>
              <label>and/or below free GB <input type="number" min="0" placeholder="off" value={form.minFreeGB ?? ""} onInput={(e) => setForm({ ...form, minFreeGB: num(e.currentTarget.value) ?? null })} /></label>
            </div>
            <div class="disk-row">
              <label><input type="radio" name="disk-mode" checked={form.mode === "alert"} onChange={() => setForm({ ...form, mode: "alert" })} /> Alert only (nothing is deleted)</label>
              <label><input type="radio" name="disk-mode" checked={form.mode === "sweep+alert"} onChange={() => setForm({ ...form, mode: "sweep+alert" })} /> Sweep, then alert (deletes old data when low)</label>
            </div>

            <div class="settings-section-title">By category</div>
            <table class="disk-table">
              <thead><tr><th>Category</th><th>Size</th><th>Sweep</th><th>Older than (days)</th><th>Keep last N</th><th>Never delete (names)</th></tr></thead>
              <tbody>
                {(Object.keys(form.categories) as api.DiskCategory[]).map((c) => {
                  const s = form.categories[c];
                  const b = state.categories.bytes[c];
                  return (
                    <tr key={c}>
                      <td>{c}</td>
                      <td>{b === undefined ? "measuring…" : fmtBytes(b)}</td>
                      <td><input type="checkbox" checked={s.enabled} onChange={(e) => setCat(c, { enabled: e.currentTarget.checked })} /></td>
                      <td><input type="number" min="1" value={s.olderThanDays} onInput={(e) => setCat(c, { olderThanDays: num(e.currentTarget.value) ?? s.olderThanDays })} /></td>
                      <td><input type="number" min="0" value={s.keepLastN} onInput={(e) => setCat(c, { keepLastN: num(e.currentTarget.value) ?? s.keepLastN })} /></td>
                      <td><input type="text" value={s.neverDelete.join(", ")} onInput={(e) => setCat(c, { neverDelete: e.currentTarget.value.split(",").map((x) => x.trim()).filter(Boolean) })} /></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <div class="dialog-hint">
              Sizes are measured hourly{state.categories.measuredAt ? ` (last ${new Date(state.categories.measuredAt).toLocaleTimeString()})` : ""}. Job directories, steps, apps, packages, secrets and history are never touched.
            </div>

            <div class="dialog-actions">
              <button class="btn" disabled={busy} onClick={() => doSweep(true)}>Preview</button>
              <button class="btn" disabled={busy} onClick={() => doSweep(false)}>Sweep now</button>
              <button class="btn btn-primary" disabled={busy} onClick={save}>Save</button>
            </div>
            {form.mode === "alert" && <div class="dialog-hint">Sweep now is refused while the mode is “Alert only”. Choose “Sweep, then alert” and Save to enable it.</div>}
          </>
        )}

        {sweep && (
          <>
            <div class="settings-section-title">{sweep.dryRun ? "Preview" : "Swept"}: {sweep.items.length} item(s), {fmtBytes(sweep.items.reduce((n, i) => n + i.bytes, 0))}</div>
            <ul class="disk-list">{sweep.items.map((i) => <li key={i.path}>{i.path} — {fmtBytes(i.bytes)} ({i.reason})</li>)}</ul>
          </>
        )}

        <div class="settings-section-title">Audit</div>
        {audit.length === 0 ? <div class="dialog-hint">No sweeps yet.</div> : (
          <ul class="disk-list">
            {audit.map((a) => (
              <li key={a.id}>
                {new Date(a.at).toLocaleString()} · {a.trigger}{a.dryRun ? " · preview" : ""} · {a.items.length} item(s), {fmtBytes(a.items.reduce((n, i) => n + i.bytes, 0))} · free {a.freeBefore.freePct.toFixed(1)}% → {a.freeAfter.freePct.toFixed(1)}%
              </li>
            ))}
          </ul>
        )}
        <div class="dialog-actions"><button class="btn" onClick={props.onClose}>Close</button></div>
      </div>
    </div>
  );
}

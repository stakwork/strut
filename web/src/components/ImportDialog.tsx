// ── Import Workflows Dialog ─────────────────────────────────────────────────
// Pick a bundle file (Export in a workflow's flyout makes one), choose what
// happens to names already here, and read what was created.

import { useState } from "preact/hooks";
import * as api from "../api";
import { errorMessage } from "../helpers";

type Bundle = { root?: string; workflows?: { name: string }[] };

export function ImportDialog(props: { onClose: () => void; onDone: (firstCreated?: string) => void | Promise<void> }) {
  const [bundle, setBundle] = useState<Bundle | null>(null);
  const [mode, setMode] = useState<"skip" | "version">("skip");
  const [results, setResults] = useState<api.ImportResult[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const pick = async (file: File | undefined) => {
    setError("");
    setBundle(null);
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text()) as Bundle;
      if (!Array.isArray(parsed.workflows)) throw new Error("not a workflow bundle");
      setBundle(parsed);
    } catch (e) {
      setError(`Can't read that file: ${errorMessage(e)}`);
    }
  };

  const run = async () => {
    if (!bundle) return;
    setBusy(true);
    setError("");
    try {
      const { results } = await api.importWorkflowBundle(bundle, mode);
      setResults(results);
      await props.onDone(results.find((r) => r.status === "created" || r.status === "versioned")?.name);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="dialog-backdrop" onClick={(e) => { if (e.target === e.currentTarget) props.onClose(); }}>
      <div class="dialog">
        <div class="dialog-title">Import workflows</div>
        {!results && (
          <>
            <div class="dialog-field">
              <label>Bundle file (.json)</label>
              <input type="file" accept="application/json,.json" onChange={(e) => void pick((e.target as HTMLInputElement).files?.[0])} />
            </div>
            {bundle && (
              <>
                <div class="dialog-hint">{bundle.workflows!.length} workflow(s): {bundle.workflows!.map((w) => w.name).join(", ")}</div>
                <div class="dialog-field">
                  <label>If a workflow already exists</label>
                  <select value={mode} onChange={(e) => setMode((e.target as HTMLSelectElement).value as "skip" | "version")}>
                    <option value="skip">Leave it as it is</option>
                    <option value="version">Publish the bundle's copy as a new version</option>
                  </select>
                </div>
              </>
            )}
          </>
        )}
        {results && (
          <ul>
            {results.map((r) => (
              <li key={r.name}>
                <b>{r.name}</b>: {r.status}{r.version ? ` (${r.version})` : ""}{r.error ? ` — ${r.error}` : ""}
              </li>
            ))}
          </ul>
        )}
        {error && <div style="color:var(--warning);font-size:12px;margin-bottom:8px;">{error}</div>}
        <div class="dialog-actions">
          <button class="btn" onClick={props.onClose}>{results ? "Close" : "Cancel"}</button>
          {!results && <button class="btn btn-primary" disabled={!bundle || busy} onClick={() => void run()}>Import</button>}
        </div>
      </div>
    </div>
  );
}

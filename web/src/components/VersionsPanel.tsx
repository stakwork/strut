import { useEffect, useState } from "preact/hooks";
import * as api from "../api";
import { ago } from "./ClaimsPanel";
import { fmtCost } from "./JobTimeline";
import { formatTokens } from "../context-meter";
import { errorMessage } from "../helpers";
import { ConfirmButton } from "./ConfirmButton";
import { Who } from "./Who";
import { SourceCode } from "./SourceCode";
import { CopyButton } from "./CopyButton";

// ── Versions panel (a Workflow flyout tab) ─────────────────────────────────
//
// The workflow's published lineage, newest first, with how often each version
// ran. "View" opens a version on the canvas (read-only, like the topbar
// picker); "YAML" unfolds the file as published — the whole document, the
// `claims:` / `sealed:` / `promotes:` blocks the canvas never shows included;
// "Make active" rolls back (or forward) — Run, schedules and claims then use
// that version. Activating publishes nothing: the next Publish still gets a
// fresh number. A version that came from a package says which release
// (`upstream`, read off the workflow's metadata): installed from it, or —
// an edit here, which carries it forward — forked from it.

const secs = (iso?: string) => (iso ? Date.parse(iso) / 1000 : undefined);
/** When a version was published: relative within a day, then the date. */
const published = (iso: string) => {
  const d = new Date(iso);
  if (Date.now() - d.getTime() < 24 * 3600 * 1000) return ago(secs(iso));
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    ...(d.getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}),
    hour: "2-digit",
    minute: "2-digit",
  });
};

/** One version's YAML, fetched the first time it is opened. A version is
 *  immutable, so the text is kept for the panel's life. */
function VersionYaml(props: { workflow: string; version: string }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const toggle = () => {
    setOpen(!open);
    if (!open && text === null) {
      setError(null);
      api.getWorkflowYaml(props.workflow, props.version).then(setText, (err) => setError(errorMessage(err)));
    }
  };
  return (
    <div>
      <div class="version-yaml-head">
        <button class="flyout-toggle" onClick={toggle} type="button">
          <span class={`flyout-toggle-caret${open ? " open" : ""}`}>▶</span>
          YAML
        </button>
        {open && text !== null && <CopyButton value={text} label={`Copy ${props.version} YAML`} />}
      </div>
      {open && (
        error ? <div class="auto-error">{error}</div>
        : text === null ? <div class="flyout-source-empty">Loading…</div>
        : <SourceCode code={text} language="yaml" />
      )}
    </div>
  );
}

export function VersionsPanel(props: {
  workflow: string;
  /** The version the canvas shows (null = the active one). */
  viewVersion: string | null;
  onView: (version: string | null) => void;
  /** Make `version` active — the caller reloads and refreshes. */
  onActivate: (version: string) => Promise<void>;
  /** Unpublished canvas edits: activating discards them, so it asks first. */
  dirty: boolean;
  onOpenJob: (job: string) => void;
}) {
  const [data, setData] = useState<Awaited<ReturnType<typeof api.getWorkflowVersions>> | null>(null);
  const [upstreams, setUpstreams] = useState<Record<string, api.Upstream>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = () =>
    api.getWorkflowVersions(props.workflow).then(setData, (err) => setError(errorMessage(err)));
  useEffect(() => {
    void refresh();
    api.getWorkflowMeta(props.workflow).then((m) => {
      const found: Record<string, api.Upstream> = {};
      for (const [v, info] of Object.entries(m.versions)) if (info.upstream) found[v] = info.upstream;
      setUpstreams(found);
    }, () => {});
  }, [props.workflow]);

  const activate = async (v: string) => {
    setBusy(v);
    setError(null);
    try {
      await props.onActivate(v);
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const shown = props.viewVersion ?? data?.active;

  return (
    <div class="flyout-body">
      <div class="flyout-section">
        <span class="auto-hint">
          The active version is what Run, schedules and claims use. Making an older version active is a rollback — nothing is
          republished.
        </span>
      </div>
      {error && <div class="auto-error">{error}</div>}
      {data === null && !error && <div class="auto-hint">Loading…</div>}
      {data?.versions.map((v) => {
        const active = v.version === data.active;
        const up = upstreams[v.version];
        const installed = v.source === "install" || v.source === "distro";
        return (
          <div class={`auto-card${active ? " is-active-version" : ""}`} key={v.version}>
            <div class="auto-card-head">
              <span class="version-name">
                {v.version}
                {active && <span class="badge badge-accent">active</span>}
                {v.version === shown && !active && <span class="badge">viewing</span>}
                {v.source && (
                  <span class="badge" title={v.actor ? `Published via ${v.source} by ${v.actor}` : `Published via ${v.source}`}>
                    {v.source}{v.actor ? <> · <Who actor={v.actor} /></> : ""}
                  </span>
                )}
              </span>
              <span class="auto-meta" title={new Date(v.createdAt).toLocaleString()}>{published(v.createdAt)}</span>
            </div>
            {v.description && <div class="auto-hint">{v.description}</div>}
            {(v.builderModel || v.builderReasoning) && (
              <div class="auto-meta" title={v.builderModel}>
                <span class="version-builder-model">
                  {v.builderModel && <>model <strong>{v.builderModel}</strong></>}
                  {v.builderModel && v.builderReasoning && " · "}
                  {v.builderReasoning && <>reasoning <strong>{v.builderReasoning}</strong></>}
                </span>
              </div>
            )}
            {(v.builderCostUsd !== undefined || v.builderUsage) && (
              <div
                class="auto-meta"
                title={
                  v.builderUsage
                    ? `Input: ${v.builderUsage.inputTokens.toLocaleString()} · Cache read: ${v.builderUsage.cacheReadTokens.toLocaleString()} · Cache write: ${v.builderUsage.cacheWriteTokens.toLocaleString()} · Output: ${v.builderUsage.outputTokens.toLocaleString()} · Total: ${v.builderUsage.totalTokens.toLocaleString()}`
                    : undefined
                }
              >
                {v.builderCostUsd !== undefined && <span>build <strong>{fmtCost(v.builderCostUsd)}</strong></span>}
                {v.builderUsage && (
                  <span>
                    {formatTokens(v.builderUsage.inputTokens)} in · {formatTokens(v.builderUsage.cacheReadTokens)} cache read · {formatTokens(v.builderUsage.cacheWriteTokens)} cache write · {formatTokens(v.builderUsage.outputTokens)} out
                  </span>
                )}
              </div>
            )}
            {v.job && (
              <div class="auto-meta">
                <span>made by job <button class="link-button" onClick={() => props.onOpenJob(v.job!)}>{v.job}</button></span>
              </div>
            )}
            {up && (
              <div class="auto-meta" title={`${up.digest}\n${up.source.ref}`}>
                <span>{installed ? "installed" : "forked"} from <strong>{up.package} {up.version}</strong></span>
              </div>
            )}
            <div class="auto-meta">
              {v.runs === 0 ? (
                <span>No runs</span>
              ) : (
                <>
                  <span>{v.runs} run{v.runs === 1 ? "" : "s"}</span>
                  {v.success > 0 && <span class="badge badge-ok">{v.success} ok</span>}
                  {v.error > 0 && <span class="badge badge-danger">{v.error} failed</span>}
                  {v.lastRunAt && <span>last {ago(secs(v.lastRunAt))}</span>}
                </>
              )}
            </div>
            <div class="auto-card-actions">
              {v.version !== shown && (
                <button class="btn" onClick={() => props.onView(active ? null : v.version)}>View</button>
              )}
              {!active && (
                <ConfirmButton class="btn btn-primary" label={busy === v.version ? "Activating…" : "Make active"}
                  disabled={busy !== null} ask={props.dirty}
                  note={`Discard your unpublished changes and make ${v.version} active?`} confirmLabel="Discard and activate"
                  onConfirm={() => void activate(v.version)} />
              )}
            </div>
            <VersionYaml workflow={props.workflow} version={v.version} />
          </div>
        );
      })}
      {data && data.unattributed > 0 && (
        <div class="auto-hint">
          {data.unattributed} older run{data.unattributed === 1 ? "" : "s"} recorded no version and {data.unattributed === 1 ? "is" : "are"} not counted.
        </div>
      )}
      {data?.more && <div class="auto-hint">Run counts are over the newest {data.scanned.toLocaleString()} runs.</div>}
    </div>
  );
}

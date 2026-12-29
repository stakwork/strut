import { useEffect, useState } from "preact/hooks";
import * as api from "../api";
import { CloseIcon, ClockIcon } from "../icons";
import { FlyoutResizer } from "./FlyoutResizer";
import { errorMessage } from "../helpers";
import { ConfirmButton } from "./ConfirmButton";
import { ClaimsPanel, claimsSummary } from "./ClaimsPanel";
import { ParamsPanel } from "./ParamsPanel";
import { AutomationsPanel } from "./AutomationsPanel";
import { VersionsPanel } from "./VersionsPanel";
import { EarningsLine, useEarnings } from "./EarningsLine";
import type { InputBinding } from "../run-inputs";

// ── Workflow Flyout ─────────────────────────────────────────────────────────
//
// Everything about the selected workflow that is not a step, one tab each:
// its params (the tunable knobs — versioned content, so edits go through
// Publish), its claims (the contract + evidence, computed on the active
// version), its automations (schedules — metadata, never a version) and its
// versions (run counts + rollback). One
// flyout means one topbar button, and the tabs exclude each other by
// construction. Which tabs exist is the caller's call: a workflow with no
// params has no Params tab, a filesystem workspace has no Claims tab, the
// history view has no Automate tab. Deleting the workflow lives at the
// bottom, out of the way.

export type WorkflowTab = "params" | "claims" | "automations" | "versions";

const LABEL: Record<WorkflowTab, string> = { params: "Params", claims: "Claims", automations: "Automate", versions: "Versions" };

/** The claims dot: what needs attention, at a glance — refuted > a to-do >
 *  unverified (or no claims at all) > every claim supported. */
export function claimsTone(claims: api.ClaimsResponse): "bad" | "todo" | "open" | "ok" {
  const sum = claimsSummary(claims.claims);
  return sum.refuted ? "bad" : sum.todos ? "todo" : sum.open || sum.total === 0 ? "open" : "ok";
}

export function claimsTitle(claims: api.ClaimsResponse): string {
  const sum = claimsSummary(claims.claims);
  if (sum.total === 0) return "No claims yet — nothing says how this workflow should behave";
  return `${sum.total} claim${sum.total === 1 ? "" : "s"}: ${sum.refuted} refuted, ${sum.open} unverified, ${sum.todos} waiting on someone`;
}


export function WorkflowFlyout(props: {
  workflow: string;
  tab: WorkflowTab;
  tabs: WorkflowTab[];
  onTab: (tab: WorkflowTab) => void;
  onClose: () => void;
  /** Delete the workflow — the caller owns selection + refresh. Rejects with
   *  the server's reason (a run still in flight), shown in the footer. */
  onDelete: () => Promise<void>;
  /** Disabled state + toggle: a disabled workflow refuses every new run and
   *  holds its schedules. The toggle rejects with the server's reason. */
  disabled?: boolean;
  onSetDisabled?: (disabled: boolean) => Promise<void>;
  // Params
  params: Record<string, unknown>;
  onParamsChange: (next: Record<string, unknown>) => void;
  onParamsValidChange: (valid: boolean) => void;
  /** Publish the working copy (params + canvas) as a new version. */
  onPublish: () => Promise<void>;
  // Claims
  claims: api.ClaimsResponse | null;
  onClaimsLoaded: (r: api.ClaimsResponse) => void;
  onOpenRun: (workflow: string, runId: string) => void;
  // Automations
  automations: api.Automation[];
  loadBindings: () => Promise<InputBinding[]>;
  onAutomationsChanged: () => void;
  // Versions
  viewVersion: string | null;
  onViewVersion: (version: string | null) => void;
  onActivateVersion: (version: string) => Promise<void>;
  onOpenJob: (job: string) => void;
  /** Unpublished canvas edits — making a version active discards them. */
  dirty: boolean;
  /** Every run of the workflow, all versions — the footer's totals. */
  runs: api.RunSummary[];
  /** The apps that grant this workflow (plans/apps.md §1.3): a chip each. */
  apps?: Array<{ name: string; title: string }>;
  onOpenApp?: (name: string) => void;
  /** Publish the workflow with `retain:` set (null: removed). */
  onSetRetain?: (retain: string | { runs: number } | null) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [toggleError, setToggleError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const scheduled = props.automations.filter((a) => a.enabled).length;
  // What anyone's runs of it earned here (plans/paid-runs.md §8): shown when
  // it is runnable now or earned before. Full scope: otherwise nothing.
  const earnings = useEarnings({ by: "item" }, props.workflow);
  const earned = earnings?.rows.find((r) => r.key === `workflow:${props.workflow}`);
  const ok = props.runs.filter((r) => r.status === "success").length;
  const failed = props.runs.filter((r) => r.status === "error").length;

  const toggle = async () => {
    setToggling(true);
    setToggleError(null);
    try {
      await props.onSetDisabled!(!props.disabled);
    } catch (err) {
      setToggleError(errorMessage(err));
    } finally {
      setToggling(false);
    }
  };
  const [exporting, setExporting] = useState(false);
  const exportBundle = async () => {
    setExporting(true);
    setToggleError(null);
    try {
      const bundle = await api.exportWorkflowBundle(props.workflow);
      const url = URL.createObjectURL(new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = `${props.workflow.replace(/[^\w.-]+/g, "_")}.workflows.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setToggleError(errorMessage(err));
    } finally {
      setExporting(false);
    }
  };
  const del = async () => {
    setDeleting(true);
    setDeleteError(null);
    try {
      await props.onDelete();
    } catch (err) {
      setDeleteError(errorMessage(err));
      setDeleting(false);
    }
  };

  return (
    <div class="flyout">
      <FlyoutResizer />
      <div class="flyout-header">
        <div>
          <div class="flyout-eyebrow">Workflow</div>
          <div class="flyout-title">{props.workflow}</div>
        </div>
        <button class="flyout-close" onClick={props.onClose} aria-label="Close"><CloseIcon /></button>
      </div>
      <div class="flyout-tabs" role="tablist">
        {props.tabs.map((t) => (
          <button
            key={t}
            role="tab"
            aria-selected={t === props.tab}
            class={`flyout-tab${t === props.tab ? " is-active" : ""}`}
            title={t === "claims" && props.claims ? claimsTitle(props.claims) : undefined}
            onClick={() => props.onTab(t)}
          >
            {t === "automations" && <ClockIcon size={12} />}
            {LABEL[t]}
            {t === "claims" && props.claims && <span class={`claims-dot claims-dot-${claimsTone(props.claims)}`} />}
            {t === "automations" && scheduled > 0 && <span class="automations-count">{scheduled}</span>}
          </button>
        ))}
      </div>
      {props.apps && props.apps.length > 0 && (
        <div class="flyout-apps" title="Apps whose grants name this workflow">
          <span class="flyout-apps-label">Used by</span>
          {props.apps.map((a) => (
            <button key={a.name} type="button" class="app-chip" onClick={() => props.onOpenApp?.(a.name)}>{a.title}</button>
          ))}
        </div>
      )}
      {earned && (
        <div class="flyout-earnings" title="Anyone may run this workflow (Publish → Public view)">
          <span class="flyout-apps-label">{earned.price ? "Sold" : "Was sold"}</span>
          <EarningsLine row={earned} {...(earned.price ? { price: earned.price } : {})} />
        </div>
      )}

      {props.tab === "params" && (
        <ParamsPanel params={props.params} onChange={props.onParamsChange} onValidChange={props.onParamsValidChange}
          dirty={props.dirty} onPublish={props.onPublish} />
      )}
      {props.tab === "claims" && (
        <div class="flyout-body">
          <div class="flyout-section">
            <span class="flyout-meta-value">
              How this workflow should behave. Status is computed from evidence on the active version — runs are verified
              automatically. A tool's own claims are on that tool.
            </span>
          </div>
          <ClaimsPanel subject={{ kind: "workflow", name: props.workflow }} onOpenRun={props.onOpenRun} onLoaded={props.onClaimsLoaded} />
        </div>
      )}
      {props.tab === "automations" && (
        <AutomationsPanel
          workflow={props.workflow}
          workflowDisabled={props.disabled}
          loadBindings={props.loadBindings}
          onOpenRun={props.onOpenRun}
          onChanged={props.onAutomationsChanged}
          onEditingChange={setEditing}
        />
      )}

      {props.tab === "versions" && (
        <VersionsPanel
          workflow={props.workflow}
          viewVersion={props.viewVersion}
          onView={props.onViewVersion}
          onActivate={props.onActivateVersion}
          dirty={props.dirty}
          onOpenJob={props.onOpenJob}
        />
      )}

      {/* The automation editor and the params' Publish bar bring their own
          action bar; the footer yields to it. */}
      {!editing && !(props.tab === "params" && props.dirty) && (
        <div class="flyout-footer">
          <span class="flyout-footer-runs" title="All runs, every version">
            {props.runs.length === 0 ? "No runs" : `${props.runs.length} run${props.runs.length === 1 ? "" : "s"}`}
            {ok > 0 && <span class="badge badge-ok">{ok} ok</span>}
            {failed > 0 && <span class="badge badge-danger">{failed} failed</span>}
          </span>
          {props.onSetRetain && <RetentionSetting workflow={props.workflow} disabled={props.dirty} onSet={props.onSetRetain} />}
          {(deleteError ?? toggleError) && <span class="flyout-footer-error">{deleteError ?? toggleError}</span>}
          <button type="button" class="btn" disabled={exporting} onClick={() => void exportBundle()}
            title="Download this workflow and every workflow it calls, as one file">Export</button>
          {props.onSetDisabled && (
            <ConfirmButton class="btn" tone="primary" ask={!props.disabled} disabled={toggling}
              label={props.disabled ? "Enable" : "Disable"}
              note={`Disable "${props.workflow}"? Every new run is refused, from Run, its schedules, jobs, agents and workflows that call it, until you enable it. Runs already going finish.`}
              confirmLabel="Disable" onConfirm={() => void toggle()} />
          )}
          <ConfirmButton label="Delete workflow" note={`Delete "${props.workflow}"? Every version, schedule and run goes with it.`}
            confirmLabel="Delete" disabled={deleting} onConfirm={del} />
        </div>
      )}
    </div>
  );
}

// ── Retention ───────────────────────────────────────────────────────────────
//
// The workflow's `retain:` (src/retention.ts): none, a window ("1h") or the
// newest N runs. Versioned content, so saving publishes a new version.

type RetainMode = "none" | "window" | "runs";

function RetentionSetting(props: { workflow: string; disabled: boolean; onSet: (retain: string | { runs: number } | null) => Promise<void> }) {
  const [flow, setFlow] = useState<api.FlowDef | null>(null);
  const [mode, setMode] = useState<RetainMode>("none");
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = () =>
    api.getWorkflowFlow(props.workflow).then((f) => {
      setFlow(f);
      const m = /^runs:(\d+)$/.exec(f.retain ?? "");
      setMode(f.retain ? (m ? "runs" : "window") : "none");
      setValue(m ? m[1]! : (f.retain ?? ""));
    }, () => {});
  useEffect(() => { void load(); }, [props.workflow]);
  if (!flow) return null;

  const next = (): string | { runs: number } | null => (mode === "none" ? null : mode === "runs" ? { runs: Number(value) } : value.trim());
  const current = flow.retain ?? "";
  const dirty = (mode === "none" ? "" : mode === "runs" ? `runs:${value}` : value.trim()) !== current;
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await props.onSet(next());
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };
  return (
    <span class="flyout-retention" title="How long finished runs keep their event log (retain:)">
      <span class="flyout-apps-label">Retention</span>
      <select value={mode} onChange={(e) => setMode((e.target as HTMLSelectElement).value as RetainMode)}>
        <option value="none">none</option>
        <option value="window">window</option>
        <option value="runs">runs</option>
      </select>
      {mode !== "none" && (
        <input value={value} placeholder={mode === "runs" ? "20" : "1h"} size={6}
          onInput={(e) => setValue((e.target as HTMLInputElement).value)} />
      )}
      {dirty && <button type="button" class="btn" disabled={saving || props.disabled} onClick={() => void save()}>Save</button>}
      {mode === "none" && flow.fleetRetention && (
        <span class="flyout-meta-value">Fleet default: {flow.fleetRetention} ({flow.fleetRetentionEnv ?? "STRUT_RETENTION"})</span>
      )}
      {error && <span class="flyout-footer-error">{error}</span>}
    </span>
  );
}

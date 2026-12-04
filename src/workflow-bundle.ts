/**
 * Workflow bundles: one JSON file holding a workflow's active YAML and,
 * recursively, every workflow its `subflow` steps name. Export is
 * de-duplicated and cycle-safe; import creates what is missing and, for a
 * name already here, skips it or publishes a new version.
 */
import yaml from "js-yaml";
import type { Step } from "./core.js";
import { walkSteps } from "./closure.js";

export const BUNDLE_FORMAT = "strut-workflows";

export interface BundleWorkflow {
  name: string;
  yaml: string;
  description?: string;
  category?: string;
}

export interface WorkflowBundle {
  format: typeof BUNDLE_FORMAT;
  version: 1;
  /** The workflow the export started from. */
  root: string;
  workflows: BundleWorkflow[];
  /** Subflow names that could not be read here (templated or absent). */
  missing?: string[];
}

/** What a bundle needs from the workspace. */
export interface BundleSource {
  getWorkflowMetadata(name: string): Promise<{ active: string; category?: string; versions: Record<string, { description?: string }> } | null>;
  getWorkflowSource(name: string, version: string): Promise<string>;
}

/** The literal child workflow names a YAML's subflow steps call. */
export function subflowNames(source: string): { names: string[]; dynamic: boolean } {
  const doc = yaml.load(source) as { steps?: Step[] } | null;
  const names = new Set<string>();
  let dynamic = false;
  walkSteps(Array.isArray(doc?.steps) ? doc!.steps! : [], (s) => {
    if (s.type !== "subflow") return;
    const wf = (s.config as Record<string, unknown> | undefined)?.["workflow"];
    if (typeof wf === "string" && wf && !wf.includes("{{")) names.add(wf);
    else dynamic = true;
  });
  return { names: [...names], dynamic };
}

export async function exportBundle(src: BundleSource, root: string): Promise<WorkflowBundle> {
  const workflows: BundleWorkflow[] = [];
  const missing = new Set<string>();
  const seen = new Set<string>();
  const visit = async (name: string): Promise<void> => {
    if (seen.has(name)) return;
    seen.add(name);
    const meta = await src.getWorkflowMetadata(name);
    if (!meta) {
      if (name !== root) missing.add(name);
      else throw new Error(`Workflow "${name}" not found`);
      return;
    }
    const text = await src.getWorkflowSource(name, meta.active);
    const description = meta.versions[meta.active]?.description;
    workflows.push({ name, yaml: text, ...(description ? { description } : {}), ...(meta.category ? { category: meta.category } : {}) });
    const { names, dynamic } = subflowNames(text);
    if (dynamic) missing.add(`(templated subflow in ${name})`);
    for (const child of names) await visit(child);
  };
  await visit(root);
  return { format: BUNDLE_FORMAT, version: 1, root, workflows, ...(missing.size ? { missing: [...missing] } : {}) };
}

/** Parse and shape-check an uploaded bundle; throws a sentence on a bad one. */
export function parseBundle(raw: unknown): WorkflowBundle {
  const b = raw as Partial<WorkflowBundle> | null;
  if (!b || b.format !== BUNDLE_FORMAT || b.version !== 1 || !Array.isArray(b.workflows)) {
    throw new Error(`Not a workflow bundle (expected format "${BUNDLE_FORMAT}", version 1)`);
  }
  const names = new Set<string>();
  for (const w of b.workflows) {
    if (!w || typeof w.name !== "string" || !w.name || typeof w.yaml !== "string") throw new Error("Every bundled workflow needs a name and yaml");
    if (names.has(w.name)) throw new Error(`Workflow "${w.name}" appears twice in the bundle`);
    names.add(w.name);
  }
  return b as WorkflowBundle;
}

export type ImportMode = "skip" | "version";
export interface ImportResult {
  name: string;
  status: "created" | "versioned" | "unchanged" | "skipped" | "error";
  version?: string;
  error?: string;
}

/** What import needs: the source's reads plus the publish. */
export interface BundleTarget extends BundleSource {
  publishWorkflow(name: string, version: string, yaml: string, description?: string, category?: string): Promise<void>;
}

/** Create what is missing; for an existing name, `skip` (default) leaves it,
 *  `version` publishes the next version (unless the YAML is identical). A
 *  failure on one workflow is reported and the rest still go in. */
export async function importBundle(dst: BundleTarget, bundle: WorkflowBundle, mode: ImportMode = "skip"): Promise<ImportResult[]> {
  const out: ImportResult[] = [];
  for (const w of bundle.workflows) {
    try {
      const meta = await dst.getWorkflowMetadata(w.name);
      if (!meta) {
        await dst.publishWorkflow(w.name, "v1", w.yaml, w.description, w.category);
        out.push({ name: w.name, status: "created", version: "v1" });
        continue;
      }
      if (mode === "skip") {
        out.push({ name: w.name, status: "skipped" });
        continue;
      }
      if ((await dst.getWorkflowSource(w.name, meta.active)).trim() === w.yaml.trim()) {
        out.push({ name: w.name, status: "unchanged", version: meta.active });
        continue;
      }
      // After the HIGHEST version, not the active one (a rollback leaves active behind).
      const top = Math.max(0, ...Object.keys(meta.versions).map((v) => parseInt(v.replace(/^v/, ""), 10) || 0));
      const version = `v${top + 1}`;
      await dst.publishWorkflow(w.name, version, w.yaml, w.description, w.category);
      out.push({ name: w.name, status: "versioned", version });
    } catch (err) {
      out.push({ name: w.name, status: "error", error: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}

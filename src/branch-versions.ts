/**
 * The VERSIONS a branch names (specs/EVAL_SPEC.md §4, beside its pages and
 * its `params`, src/branches.ts): workflows and steps that are at another
 * version there than the live one. A run on the branch that asks for one of
 * them by its bare name gets the version named; every other run gets the
 * live one, and nothing live changes.
 *
 * No lookup knows of it. A run on a branch reads the workspace and the step
 * registry through a view (`workspaceAt`, `registryAt`) in which the
 * version named IS the active one, so whatever resolves a bare name follows:
 * a subflow, a loop's body, a step an agent is granted, the hashes a run
 * records. The runner binds both on every
 * run on a branch; a door that loads a run's own workflow loads it from the
 * same view. A reference that says its own version (`type@vN`, a `subflow`'s
 * `version`) asks for no active one, and keeps it.
 *
 * A version that is gone fails the run that asks for it: never the live one
 * in its place.
 */
import type { StepRegistry } from "./core.js";
import type { SubflowResolver } from "./runner.js";
import { resolveStep, withStepsAt, type ResolvedStep } from "./steps/registry.js";
import type { WorkspaceStore } from "./workspace.js";

/** Version labels (`vN`), by workflow name and by step type. */
export interface BranchVersions {
  workflows?: Record<string, string>;
  steps?: Record<string, string>;
}

/** What a view reads of a branch's record (src/branches.ts `ConceptBranch`). */
export interface VersionedBranch {
  name: string;
  versions?: BranchVersions;
}

/** The version `branch` names of a workflow, if it names one. */
export const workflowVersionOn = (branch: VersionedBranch | null | undefined, name: string): string | undefined => {
  const named = branch?.versions?.workflows;
  return named && Object.hasOwn(named, name) ? named[name] : undefined;
};

/** Why a run on `branch` cannot have a version it names. */
const versionGone = (branch: VersionedBranch, what: string, err: unknown): Error =>
  new Error(`branch_version: Concept branch "${branch.name}" names ${what}, which this strut server cannot run: ${err instanceof Error ? err.message : String(err)}`);

/** The workspace as a run on `branch` reads it. Itself where the branch names no version. */
export function workspaceAt<W extends SubflowResolver>(workspace: W, branch: VersionedBranch | null | undefined): W {
  if (!branch?.versions) return workspace;
  const at = (name: string) => workflowVersionOn(branch, name);
  // A resolver may be the two workflow reads alone (`SubflowResolver`).
  const ws = workspace as SubflowResolver & Partial<WorkspaceStore>;
  const view: Partial<WorkspaceStore> = {
    async getWorkflow(name) {
      const version = at(name);
      if (!version) return ws.getWorkflow(name);
      return ws.getWorkflowVersion(name, version).catch((err: unknown) => {
        throw versionGone(branch, `version ${version} of the workflow "${name}"`, err);
      });
    },
  };
  if (ws.getWorkflowHash) view.getWorkflowHash = (name, version) => ws.getWorkflowHash!(name, version ?? at(name));
  if (ws.getWorkflowMetadata) {
    view.getWorkflowMetadata = async (name) => {
      const meta = await ws.getWorkflowMetadata!(name);
      const version = at(name);
      return meta && version ? { ...meta, active: version } : meta;
    };
  }
  if (ws.getActiveStepHashes && ws.getStepMetadata) {
    view.getActiveStepHashes = async () => {
      const hashes = { ...(await ws.getActiveStepHashes!()) };
      for (const [type, version] of Object.entries(branch.versions!.steps ?? {})) {
        const hash = (await ws.getStepMetadata!(type))?.versions[version]?.hash;
        if (hash) hashes[type] = hash;
        else delete hashes[type];
      }
      return hashes;
    };
  }
  return Object.assign(Object.create(workspace), view) as W;
}

/** The registry as a run on `branch` has it: each step the branch names is
 *  that version of it. Loaded now, since a registry is read synchronously, so
 *  one that is gone fails the run at its start. Itself where the branch names
 *  no step. */
export async function registryAt(registry: StepRegistry, branch: VersionedBranch | null | undefined): Promise<StepRegistry> {
  const steps = Object.entries(branch?.versions?.steps ?? {});
  if (!branch || !steps.length) return registry;
  const at = new Map<string, ResolvedStep>();
  for (const [type, version] of steps) {
    try {
      at.set(type, await versionOf(registry, type, version));
    } catch (err) {
      throw versionGone(branch, `version ${version} of the step "${type}"`, err);
    }
  }
  return withStepsAt(registry, at);
}

/** One version of a step, as a pin of it is resolved: a core or lib step, or
 *  a version that is not there or does not load, throws why. */
async function versionOf(registry: StepRegistry, type: string, version: string): Promise<ResolvedStep> {
  const step = await resolveStep(registry, `${type}@${version}`);
  if (!step?.version) throw new Error(`"${version}" is not a version`);
  return step;
}

/** `value` as a branch's versions, or why it cannot be: each one named is
 *  there to run, now. Undefined when it names none. */
export async function parseVersions(value: unknown, workspace: Pick<WorkspaceStore, "getWorkflowMetadata">, registry: StepRegistry): Promise<{ versions?: BranchVersions } | { error: string }> {
  if (value === undefined) return {};
  const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  const labels = (v: unknown): v is Record<string, string> | undefined => v === undefined || (isMap(v) && Object.values(v).every((x) => typeof x === "string" && x));
  if (!isMap(value) || !Object.keys(value).every((k) => k === "workflows" || k === "steps") || !labels(value["workflows"]) || !labels(value["steps"])) {
    return { error: "versions is { workflows?: { <workflow>: <version> }, steps?: { <step type>: <version> } }" };
  }
  const { workflows = {}, steps = {} } = value;
  for (const [name, version] of Object.entries(workflows)) {
    const meta = await workspace.getWorkflowMetadata(name).catch(() => null);
    if (!meta) return { error: `versions name the workflow "${name}", which is not here` };
    if (!Object.hasOwn(meta.versions, version)) return { error: `versions name ${version} of the workflow "${name}", which has no such version (it has ${Object.keys(meta.versions).join(", ")})` };
  }
  for (const [type, version] of Object.entries(steps)) {
    const problem = await versionOf(registry, type, version).then(() => null, (err: unknown) => (err instanceof Error ? err.message : String(err)));
    if (problem) return { error: `versions name ${version} of the step "${type}": ${problem}` };
  }
  const versions: BranchVersions = { ...(Object.keys(workflows).length ? { workflows } : {}), ...(Object.keys(steps).length ? { steps } : {}) };
  return Object.keys(versions).length ? { versions } : {};
}

import yaml from "js-yaml";
import { parseStepRef } from "../step-ref.js";

export interface ExtractedWorkflowStep {
  step_id: string;
  step_path: string;
  step_type: string;
  step_version?: string;
  step_index: number;
  when_gate?: boolean;
  parent_step_id?: string;
  config_json?: string;
}

export interface ExtractedWorkflowGraph {
  steps: ExtractedWorkflowStep[];
  /** Top-level step paths with no predecessors (`FIRST_STEP` targets). */
  entryPaths: string[];
  /** Directed dependency edges (`predecessor -> successor`, `NEXT` edges). */
  nextEdges: Array<{ from: string; to: string }>;
  /** Parent-to-nested-step edges (`HAS_CHILD_STEP` edges). */
  childEdges: Array<{ parent: string; child: string }>;
}

const EMPTY_GRAPH: ExtractedWorkflowGraph = {
  steps: [],
  entryPaths: [],
  nextEdges: [],
  childEdges: [],
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function isStepObject(v: unknown): v is Record<string, unknown> & { type: string } {
  return isRecord(v) && typeof v["type"] === "string" && v["type"].length > 0;
}

function allocatePath(candidate: string, used: Set<string>): string {
  if (!used.has(candidate)) {
    used.add(candidate);
    return candidate;
  }
  let n = 2;
  while (used.has(`${candidate}_${n}`)) n++;
  const unique = `${candidate}_${n}`;
  used.add(unique);
  return unique;
}

/**
 * Pure extractor: parse a workflow YAML (or parsed workflow object) into a
 * deterministic step graph (`StrutWorkflowStep` nodes + `FIRST_STEP`, `NEXT`,
 * and `HAS_CHILD_STEP` edges).
 */
export function extractWorkflowSteps(
  source: string | Record<string, unknown> | null | undefined,
): ExtractedWorkflowGraph {
  let parsed: unknown = source;
  if (typeof source === "string") {
    try {
      parsed = yaml.load(source);
    } catch {
      return { steps: [], entryPaths: [], nextEdges: [], childEdges: [] };
    }
  }
  if (!isRecord(parsed) || !Array.isArray(parsed["steps"])) {
    return { ...EMPTY_GRAPH, steps: [], entryPaths: [], nextEdges: [], childEdges: [] };
  }

  const steps: ExtractedWorkflowStep[] = [];
  const entryPaths: string[] = [];
  const nextEdges: Array<{ from: string; to: string }> = [];
  const childEdges: Array<{ parent: string; child: string }> = [];
  const usedPaths = new Set<string>();

  const extractNested = (raw: Record<string, unknown>, parentPath: string, baseType: string): void => {
    let childIndex = 0;

    if ((baseType === "foreach" || baseType === "loop") && isRecord(raw["config"])) {
      const body = raw["config"]["body"];
      if (isStepObject(body)) {
        const childId = typeof body["id"] === "string" && body["id"].length > 0 ? body["id"] : "body";
        const childPath = allocatePath(`${parentPath}.${childId}`, usedPaths);
        childEdges.push({ parent: parentPath, child: childPath });
        addStep(body, childId, childPath, childIndex++, parentPath);
      }
    }

    if (isRecord(raw["options"])) {
      const onError = raw["options"]["onError"];
      if (isStepObject(onError)) {
        const childId = typeof onError["id"] === "string" && onError["id"].length > 0 ? onError["id"] : "onError";
        const childPath = allocatePath(`${parentPath}.onError`, usedPaths);
        childEdges.push({ parent: parentPath, child: childPath });
        addStep(onError, childId, childPath, childIndex++, parentPath);
      }
    }
  };

  const addStep = (
    raw: Record<string, unknown> & { type: string },
    stepId: string,
    stepPath: string,
    stepIndex: number,
    parentStepId?: string,
  ): void => {
    const ref = parseStepRef(raw.type);
    const extracted: ExtractedWorkflowStep = {
      step_id: stepId,
      step_path: stepPath,
      step_type: ref.type,
      ...(ref.version ? { step_version: ref.version } : {}),
      step_index: stepIndex,
      ...(typeof raw["when"] === "boolean" ? { when_gate: raw["when"] } : {}),
      ...(parentStepId ? { parent_step_id: parentStepId } : {}),
      ...(raw["config"] != null ? { config_json: JSON.stringify(raw["config"]) } : {}),
    };
    steps.push(extracted);
    extractNested(raw, stepPath, ref.type);
  };

  // First pass: register top-level steps and their nested subtrees.
  const topLevel: Array<{ raw: Record<string, unknown> & { type: string }; id: string; path: string }> = [];
  for (let i = 0; i < parsed["steps"].length; i++) {
    const raw = parsed["steps"][i];
    if (!isStepObject(raw)) continue;
    const stepId = typeof raw["id"] === "string" && raw["id"].length > 0 ? raw["id"] : `step_${i}`;
    const stepPath = allocatePath(stepId, usedPaths);
    topLevel.push({ raw, id: stepId, path: stepPath });
    addStep(raw, stepId, stepPath, i);
  }

  // Map top-level step id -> step_path for resolving `depends`.
  const pathById = new Map<string, string>();
  for (const t of topLevel) {
    if (!pathById.has(t.id)) pathById.set(t.id, t.path);
  }

  // Second pass: resolve FIRST_STEP and NEXT edges across top-level steps.
  for (let i = 0; i < topLevel.length; i++) {
    const { raw, path } = topLevel[i]!;
    let rawDeps: string[];
    if (raw["depends"] != null) {
      if (Array.isArray(raw["depends"])) {
        rawDeps = raw["depends"].filter((d): d is string => typeof d === "string");
      } else if (typeof raw["depends"] === "string") {
        rawDeps = [raw["depends"]];
      } else {
        rawDeps = [];
      }
    } else if (i > 0) {
      rawDeps = [topLevel[i - 1]!.id];
    } else {
      rawDeps = [];
    }

    const seenDeps = new Set<string>();
    const resolvedDeps: string[] = [];
    for (const depId of rawDeps) {
      const fromPath = pathById.get(depId);
      if (!fromPath || seenDeps.has(fromPath)) continue;
      seenDeps.add(fromPath);
      resolvedDeps.push(fromPath);
    }

    if (resolvedDeps.length === 0) {
      entryPaths.push(path);
    } else {
      for (const from of resolvedDeps) {
        nextEdges.push({ from, to: path });
      }
    }
  }

  return { steps, entryPaths, nextEdges, childEdges };
}

import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import yaml from "js-yaml";
import { z } from "zod";
import { automationDraftSchema, normalizeTrigger, triggerSchema, type Automation, type AutomationDraft, type Trigger, type TriggerDraft } from "./automations.js";
import type { RunStore } from "./store.js";
import { contentHash } from "./version.js";
import type { WorkspaceStore } from "./workspace.js";

/**
 * System workflows: built-in automations strut ships, one folder each under
 * src/workflows/system/<name>/ (copied into build/ with the rest of
 * src/workflows) holding `workflow.yaml` and `automation.json`. On boot each
 * is installed as a workflow of category "system" plus its automation, OFF,
 * but for the ones this server has on by default (`InstallOptions.on`: the
 * dream, where strut seeded the organization's root it tends).
 * A folder with no `automation.json` is a workflow something else runs
 * (`concept-check`, the check on a claim about a Concept): installed the
 * same, with no automation.
 *
 * A shipped version is labelled `s-<content hash>`. A seed always matches
 * git, so the rules are:
 * - no workflow: create it at the shipped version, with its automation off;
 * - otherwise the shipped version is the active one: published when new,
 *   made active again when it is not (an older shipped version, or a
 *   version edited in strut — kept in the history, active until the next
 *   boot);
 * - no automation on the workflow: a person deleted it. Recreate it, off;
 * - a workflow of the same name that was never shipped (no `s-` version,
 *   not category system) is the user's own and is left alone.
 *
 * An automation a person set (its enabled flag, its trigger, its input) is
 * never touched, except its name: one still carrying a name listed in
 * automation.json's `formerNames` (a name strut shipped before) takes the
 * shipped name. A name the user chose is left alone. One nobody set runs when
 * automation.json says, and is on or off as this server has it by default, at
 * every boot. `Automation.setBy`
 * says which it is: strut writes it here, and any change through the
 * automations' doors makes it a person's (scheduler.ts).
 *
 * One from before `setBy` was kept is decided once, where it is on by
 * default, by what is on record (`leftAsShipped`). A person's hand shows in
 * its rhythm, name, input or callback, in its being on, in another automation
 * beside it, and in its ever having fired: it was installed off, so somebody
 * switched it on or pressed Run now. What leaves no trace is one switched on
 * and off again before it fired, or deleted (the next boot made it again):
 * either reads as never touched.
 */
export const SYSTEM_CATEGORY = "system";

/** Who a memory write from inside a system workflow is recorded as. */
export const SYSTEM_WRITER = "janitor";

export const SYSTEM_DIR = fileURLToPath(new URL("./workflows/system/", import.meta.url));

/** The workflows strut ships, one folder each: listed once, at load. */
const SHIPPED = existsSync(SYSTEM_DIR) ? readdirSync(SYSTEM_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : [];

/** Is `name` one of the workflows strut ships? */
export const isSystemWorkflow = (name: string): boolean => SHIPPED.includes(name);

export function shippedVersionLabel(yamlText: string): string {
  return `s-${contentHash(yamlText).slice(0, 8)}`;
}

/** automation.json: an automation draft plus the names, and the rhythms, strut shipped it with before. */
const shippedAutomationSchema = automationDraftSchema.extend({ formerNames: z.array(z.string()).default([]), formerTriggers: z.array(triggerSchema).default([]) });

/** When an automation runs, without what its server filled in: the zone, and where an interval counts from. */
const rhythm = (trigger: TriggerDraft): string => {
  const { tz: _, anchor: __, ...rest } = normalizeTrigger(trigger, new Date()) as Trigger & { anchor?: string };
  return JSON.stringify(Object.entries(rest).sort());
};

export type InstallAction = "created" | "updated" | "unchanged" | "skipped";
/** `automation`: the one made, or switched, by this call, and whether it is `on`. */
type Installed = { version: string; action: InstallAction; automation?: string; on?: boolean };

export interface InstallOptions {
  /** On unless a person says otherwise. */
  on?: boolean;
  /** Where its runs are: whether an automation from before `setBy` ever fired. */
  store?: Pick<RunStore, "listRuns" | "getRunSummary" | "getRunEvents">;
}

/** Whether nothing on record shows a person's hand in an automation from before `setBy` was kept. */
async function leftAsShipped(workflow: string, all: readonly Automation[], draft: AutomationDraft, rhythms: readonly string[], store: InstallOptions["store"]): Promise<boolean> {
  const [a] = all;
  if (all.length !== 1 || !a || a.enabled || a.callback || a.name !== draft.name) return false;
  if (!rhythms.includes(rhythm(a.trigger)) || JSON.stringify(a.input) !== JSON.stringify(draft.input ?? {})) return false;
  if (!store) return false;
  // A finished run keeps its summary when its log is evicted; one that died with its process has only the log.
  for (const id of await store.listRuns(workflow)) {
    const summary = await store.getRunSummary(workflow, id);
    const by = summary ? summary.automation : (await store.getRunEvents(workflow, id)).find((e) => e.type === "run.start")?.automation;
    if (by?.id === a.id) return false;
  }
  return true;
}

/** Install one system workflow. `automationJson` is the parsed automation.json; undefined, it gets no automation. */
export async function installSystemWorkflow(
  workspace: WorkspaceStore,
  name: string,
  yamlText: string,
  automationJson: unknown,
  { on = false, store }: InstallOptions = {},
): Promise<Installed> {
  const label = shippedVersionLabel(yamlText);
  const description = (yaml.load(yamlText) as { description?: string } | null)?.description;
  const shipped = automationJson === undefined ? undefined : shippedAutomationSchema.parse(automationJson);
  const publish = () => workspace.publishWorkflow(name, label, yamlText, description, SYSTEM_CATEGORY, undefined, { source: "seed" });

  const meta = await workspace.getWorkflowMetadata(name);
  let action: InstallAction = "unchanged";
  if (!meta) {
    await publish();
    action = "created";
  } else if (meta.category !== SYSTEM_CATEGORY && !Object.keys(meta.versions).some((v) => v.startsWith("s-"))) {
    // A workflow of this name that strut never shipped is the user's own: leave it.
    return { version: meta.active, action: "skipped" };
  } else {
    if (meta.category !== SYSTEM_CATEGORY) await workspace.setWorkflowCategory(name, SYSTEM_CATEGORY);
    if (!meta.versions[label]) {
      await publish(); // activates it
      action = "updated";
    } else if (meta.active !== label) {
      await workspace.setActiveVersion(name, label);
      action = "updated";
    }
  }

  if (!shipped) return { version: label, action };
  const { formerNames, formerTriggers, ...draft } = shipped;
  const list = meta?.automations ?? [];
  if (list.length) {
    const named = list.map((a) => (formerNames.includes(a.name) ? { ...a, name: draft.name } : a));
    const untouched = on && named.some((a) => !a.setBy) && (await leftAsShipped(name, named, draft, [draft.trigger, ...formerTriggers].map(rhythm), store));
    const asShipped = (a: Automation): Automation => ({
      ...a,
      enabled: on,
      ...(rhythm(a.trigger) === rhythm(draft.trigger) ? {} : { trigger: normalizeTrigger(draft.trigger, new Date()) }),
      setBy: "strut",
    });
    const next = named.map((a): Automation => {
      if (a.setBy === "strut") return asShipped(a);
      if (a.setBy || !on) return a;
      return untouched ? asShipped(a) : { ...a, setBy: "person" };
    });
    if (JSON.stringify(next) !== JSON.stringify(list)) await workspace.setWorkflowAutomations(name, next);
    const turned = next.find((a, i) => a.enabled !== list[i]!.enabled);
    return { version: label, action, ...(turned ? { automation: turned.id, on: turned.enabled } : {}) };
  }
  // Its workflow was here and it was not: a person deleted it.
  const deleted = !!meta;
  const automation: Automation = {
    id: `a-${randomUUID().slice(0, 8)}`,
    name: draft.name,
    enabled: on && !deleted,
    trigger: normalizeTrigger(draft.trigger, new Date()),
    input: draft.input ?? {},
    setBy: deleted ? "person" : "strut",
  };
  await workspace.setWorkflowAutomations(name, [automation]);
  return { version: label, action, automation: automation.id, on: automation.enabled };
}

/** Install every system workflow strut ships: the boot step `createStrut`
 *  runs. `on`: the ones that are on here unless a person says otherwise. */
export async function installSystemWorkflows(workspace: WorkspaceStore, { on = [], store }: { on?: readonly string[]; store?: InstallOptions["store"] } = {}): Promise<Array<Installed & { name: string }>> {
  const out = [];
  for (const name of SHIPPED) {
    // One broken folder never keeps the others from installing.
    try {
      const yamlText = await readFile(join(SYSTEM_DIR, name, "workflow.yaml"), "utf-8");
      const automationFile = join(SYSTEM_DIR, name, "automation.json");
      const automationJson = existsSync(automationFile) ? JSON.parse(await readFile(automationFile, "utf-8")) : undefined;
      out.push({ name, ...(await installSystemWorkflow(workspace, name, yamlText, automationJson, { on: on.includes(name), store })) });
    } catch (err) {
      console.warn(`[system] could not install ${name}:`, err instanceof Error ? err.message : err);
    }
  }
  // A built-in strut no longer ships (removed or renamed) keeps its record,
  // but its automations are switched off: nothing runs that strut did not ship.
  try {
    for (const w of await workspace.listWorkflows()) {
      if (w.category !== SYSTEM_CATEGORY || SHIPPED.includes(w.name) || !w.automations?.some((a) => a.enabled)) continue;
      await workspace.setWorkflowAutomations(w.name, w.automations.map((a) => ({ ...a, enabled: false })));
      console.log(`[system] ${w.name} is no longer shipped: its automations are off`);
    }
  } catch (err) {
    console.warn("[system] could not check for unshipped system workflows:", err instanceof Error ? err.message : err);
  }
  return out;
}

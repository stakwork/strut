/**
 * `automation/*` from an app's page: the schedules of the workflows the app's
 * `grants.automations` names, managed AS THE VIEWER (docs/automations.md "From
 * an app's page"; docs/security.md). Thin over the one policy layer the HTTP
 * routes use (`Automations`, src/scheduler.ts): every rule about triggers,
 * inputs and a package's own schedules lives there, so a page cannot do what
 * the routes refuse.
 *
 * What a page adds is the door's checks, all here:
 *  - the workflow is in `grants.automations` (names, or a `*` glob such as
 *    `acme/ops/*`), never a sealed one;
 *  - a signed-in viewer (the call's actor): none, nothing;
 *  - reads (`list`, `preview`) are what `GET /automations` shows any person;
 *    a change (`create`, `update`, `delete`) is what the routes gate behind
 *    `requireApiKey`, an ADMIN's: `viewer.admin`, the connection holding full
 *    scope — never a member's or a visitor's;
 *  - a fire runs as the workflow's OWNER (`runsAs`), so a page makes or
 *    re-times a schedule only on a workflow the viewer owns (an ownerless one
 *    the viewer adopts, as the route does): never one that would run as
 *    someone else. Pause and resume change on or off alone and keep whoever
 *    it ran as;
 *  - never served: `automation/run-now` (a fire off-schedule), a `callback`
 *    (a credential), a chosen `id`.
 */
import { globToRegExp } from "../closure.js";
import { nameInPackageAsync, packagePrefixOf } from "../package-lookup.js";
import type { Automations } from "../scheduler.js";
import type { WorkspaceStore } from "../workspace.js";
import type { AppManifest } from "./manifest.js";

/** The `automation/*` tools a page may call, with what each does. */
export const APP_AUTOMATION_TOOLS = {
  "automation/list": "the schedules of the granted workflows ({ workflow?, id? } narrows)",
  "automation/preview": "a trigger's sentence and next fires; writes nothing",
  "automation/create": "{ workflow, name, trigger, input?, enabled? }",
  "automation/update": "{ workflow, id, name?, trigger?, input?, enabled? } — enabled: false pauses, true resumes",
  "automation/delete": "{ workflow, id }",
} as const;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The pure check, before anything is read: the reason a call is refused, or null. */
export function automationRefusal(type: string, config: Record<string, unknown>, manifest: AppManifest): string | null {
  if (!(type in APP_AUTOMATION_TOOLS)) {
    return `"${type}" is not a thing a page does: a page lists, previews, creates, updates (pause, resume, re-time) and deletes schedules; a fire off-schedule runs a workflow as its owner and stays with the person (POST …/fire)`;
  }
  if (!manifest.grants.automations.length) return `"${type}" needs grants.automations in app.yaml: the workflows whose schedules this app may manage (names, or a prefix such as "acme/ops/*")`;
  const wf = config["workflow"];
  if (wf === undefined && (type === "automation/list" || type === "automation/preview")) return null;
  if (typeof wf !== "string" || !wf) return `${type} needs \`workflow\``;
  if (wf.includes("{{")) return `${type}: \`workflow\` must be a literal name, not a template`;
  if (type !== "automation/list" && "callback" in config) return `${type}: a page sets no callback (its URL is a credential: over HTTP only)`;
  if (type === "automation/create" && "id" in config) return `${type}: the id is strut's to mint`;
  return null;
}

export interface AppAutomationCall {
  type: string;
  config: Record<string, unknown>;
  manifest: AppManifest;
  /** The app's name: a package's own app names its package's workflows bare. */
  app: string;
  /** The viewer: the connection's actor, and whether it holds full scope. */
  viewer: { actor?: string; admin?: boolean };
  api: Automations;
  workspace: Pick<WorkspaceStore, "getWorkflow" | "getWorkflowMetadata" | "setWorkflowOwner">;
}

/** The result, or the refusal. A policy error (a package's schedule, a bad trigger) is the routes' own message. */
export async function runAppAutomation(call: AppAutomationCall): Promise<{ result: unknown } | { error: string }> {
  const { type, config, manifest, viewer, api, workspace } = call;
  const no = automationRefusal(type, config, manifest);
  if (no) return { error: no };
  const pkg = packagePrefixOf(call.app);
  const has = async (n: string) => !!(await workspace.getWorkflowMetadata(n).catch(() => null));
  const resolve = (n: string) => nameInPackageAsync(pkg, n, has);
  const grants = await Promise.all(manifest.grants.automations.map(async (g) => (g.includes("*") ? g : resolve(g))));
  const granted = (wf: string) => grants.some((g) => (g.includes("*") ? globToRegExp(g).test(wf) : g === wf));
  if (type === "automation/preview") return answer(api.preview(config["trigger"]));
  if (!viewer.actor) return { error: `${type} refused: no signed-in viewer — a schedule is managed by a person` };
  const wanted = typeof config["workflow"] === "string" ? await resolve(config["workflow"]) : undefined;
  if (wanted !== undefined) {
    if (!granted(wanted)) return { error: `${type} refused: workflow "${wanted}" is not in this app's grants.automations: ${manifest.grants.automations.join(", ")}` };
    if ((await workspace.getWorkflow(wanted).catch(() => null))?.sealed) return { error: `${type} refused: "${wanted}" is a sealed workflow` };
  }
  if (type === "automation/list") {
    const id = config["id"];
    const rows = wanted !== undefined ? await api.list(wanted) : (await api.list()).filter((a) => granted(a.workflow));
    return { result: { automations: typeof id === "string" ? rows.filter((a) => a.id === id) : rows } };
  }
  const workflow = wanted!;
  // The routes' gate: a change is an admin's (requireApiKey, full scope).
  if (!viewer.admin) return { error: `${type} refused: changing a schedule is an admin's, as POST/PATCH/DELETE …/automations are` };
  const pick = (...keys: string[]) => Object.fromEntries(keys.filter((k) => k in config).map((k) => [k, config[k]]));
  const fields = pick("name", "trigger", "input", "enabled");
  const asViewer = async (): Promise<string | null> => {
    const owner = (await workspace.getWorkflowMetadata(workflow).catch(() => null))?.owner;
    if (!owner) {
      await workspace.setWorkflowOwner(workflow, viewer.actor!);
      return null;
    }
    return owner === viewer.actor ? null : `${workflow} is owned by ${owner}, and its schedules run as its owner: a page makes or re-times one only on a workflow the viewer owns`;
  };
  if (type === "automation/create") {
    const owned = await asViewer();
    if (owned) return { error: `${type} refused: ${owned}` };
    return answer(await api.create(workflow, fields));
  }
  const id = config["id"];
  if (typeof id !== "string" || !id) return { error: `${type} needs \`id\`` };
  if (type === "automation/delete") return answer(await api.remove(workflow, id));
  // update: on or off alone keeps whom it runs as; anything else is the viewer's own.
  const current = (await api.list(workflow)).find((a) => a.id === id);
  const retimes = ["name", "trigger", "input"].some((k) => k in fields);
  if (current && !current.package && retimes) {
    const owned = await asViewer();
    if (owned) return { error: `${type} refused: ${owned}` };
  }
  return answer(await api.update(workflow, id, fields));
}

/** A policy result as the page reads it: `ok` is the layer's, not the page's. */
function answer(r: object): { result: unknown } | { error: string } {
  if (isRecord(r) && typeof r["error"] === "string") return { error: r["error"] };
  const { ok: _ok, ...rest } = r as Record<string, unknown>;
  return { result: rest };
}

export function isAppAutomationType(type: string): boolean {
  return type.startsWith("automation/");
}

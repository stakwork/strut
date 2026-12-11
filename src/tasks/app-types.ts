/**
 * The task types an APP declares (`tasks:` in its app.yaml,
 * src/apps/manifest.ts `appTasksSchema`): the part of a type that is the
 * app's (`APP_TASK_FIELDS`) — what workers call it and its intro, the
 * answer and the files its page sends, whether its workers pick their task,
 * how long a lease and a task last. Every type names one app, the one that
 * takes and answers its tasks, so this is that app's contract. The rest of
 * a type — on or off, who may take it, what it pays, its limits, tests and
 * copies — is an admin's, in the Workers app, and nothing here writes it.
 * So an app a package installs brings the types its workflows' `human`
 * steps ask for, and the box's admin turns each one on.
 *
 * - `appTaskTypeProblems` (every build): each declaration checked as
 *   `task/set-type` checks those fields, the app's grants reaching
 *   `task/next` and `task/submit`, and a name another app's type holds
 *   refused.
 * - `declareAppTaskTypes` (a publish, before its version is recorded; not
 *   one that puts its version beside the active one): a new type is made
 *   TURNED OFF and invite-only; one of this app's has the declared fields
 *   set and keeps the rest (`mergeType`); one already so is not written. A
 *   field the manifest leaves out keeps the type's value, and nothing is
 *   removed: a type the app no longer declares stays as it is.
 * - `appTypesMissing`: of the types some apps declare, those absent or
 *   turned off — `missing.types` on `GET /packages` and on an install, what
 *   a host asks an admin to turn on.
 *
 * AN APP ON A PACKAGE (its `worker:` names one, src/apps/manifest.ts) brings
 * its kinds of work to that package, where its page's work is: never to the
 * task store, so an app still on the task store and one on a package run
 * side by side. The package is the one that answers `human` here and names
 * a `declare` step (src/human-provider.ts); it is handed `{ app, title,
 * tasks }`, the declarations as written, and says which fields an app may write and
 * what a new one starts as.
 * - `packageTaskProblems` (every build): only that the package takes them.
 * - `declareToPackage` (a publish, where `declareAppTaskTypes` runs): its
 *   `declare` step, whose throw refuses the publish.
 * `appTypesMissing` leaves such an app out: the package's own admin page
 * shows what is off.
 */
import { APP_TASK_FIELDS, MANIFEST_FILE, type AppManifest } from "../apps/manifest.js";
import { humanDeclared, type HumanDeclare, type HumanProvider } from "../human-provider.js";
import { taskAppProblem } from "./answer-schema.js";
import { mergeType, typeChangeInput, type TypeFields } from "./set-type.js";
import { sameJson } from "./task-tests.js";
import type { TaskType } from "./task-store.js";
import type { TasksCapability } from "./tasks.js";

/** The declared fields, checked as `task/set-type` checks them. */
const declaredInput = typeChangeInput.pick({ name: true, title: true, intro: true, answer: true, attachments: true, pick: true, leaseSeconds: true, withinHours: true });

/** What a publish did to the types its app declares. */
export interface DeclaredTaskTypes {
  /** Made, turned off and invite-only: an admin turns each on. */
  created: string[];
  /** Of this app's, the ones whose declared fields changed. */
  changed: string[];
}

/** What is wrong with the task types `manifest` declares, one line each;
 *  empty when nothing is. `types` are this server's; `app` the app's name,
 *  absent for a directory built before it has one (whose names are then
 *  not checked against the types other apps hold). */
export function appTaskTypeProblems(manifest: AppManifest, types: ReadonlyArray<Pick<TaskType, "name" | "app">>, app?: string): string[] {
  const declared = Object.entries(manifest.tasks ?? {});
  if (!declared.length) return [];
  const out: string[] = [];
  if (taskAppProblem(app ?? "", manifest)) {
    out.push(`${MANIFEST_FILE}: tasks: a worker takes and answers these types' tasks on this app's page, so grants.steps needs task/next and task/submit (task/* covers both)`);
  }
  for (const [name, fields] of declared) {
    const parsed = declaredInput.safeParse({ name, ...fields });
    if (!parsed.success) {
      for (const i of parsed.error.issues) {
        const at = i.path[0] === "name" ? "" : i.path.map((p) => `.${String(p)}`).join("");
        out.push(`${MANIFEST_FILE}: tasks.${name}${at}: ${i.message}`);
      }
    }
    const held = app ? types.find((t) => t.name === name) : undefined;
    if (held && held.app !== app) out.push(`${MANIFEST_FILE}: tasks.${name}: the task type ${name} is the app ${held.app}'s — give this app's type another name`);
  }
  return out;
}

/** Make or update the task types `manifest` declares, as the app `app`'s
 *  (the module comment). `by` is who published it, the types' `changedBy`. */
export async function declareAppTaskTypes(tasks: Pick<TasksCapability, "types" | "setType">, app: string, manifest: AppManifest, by?: string): Promise<DeclaredTaskTypes> {
  const out: DeclaredTaskTypes = { created: [], changed: [] };
  const declared = Object.entries(manifest.tasks ?? {});
  if (!declared.length) return out;
  const types = await tasks.types();
  for (const [name, fields] of declared) {
    const existing = types.find((t) => t.name === name);
    if (existing && existing.app !== app) throw new Error(`tasks.${name}: the task type ${name} is the app ${existing.app}'s`);
    const change = { app, ...fields, ...(existing ? {} : { enabled: false, open: false }) } as TypeFields;
    const input = mergeType(name, existing, change);
    if (existing && APP_TASK_FIELDS.every((f) => sameJson(input[f], existing[f]))) continue;
    await tasks.setType(name, input, by);
    (existing ? out.changed : out.created).push(name);
  }
  return out;
}

/** What is wrong with the kinds of work an app on a package declares: that
 *  package (`worker:`) is not the one that answers `human` here, or names
 *  no `declare` step. `provider` is the box's. Empty when nothing is. */
export function packageTaskProblems(manifest: AppManifest, provider: HumanProvider | undefined): string[] {
  const pkg = manifest.worker;
  if (!pkg || !Object.keys(manifest.tasks ?? {}).length) return [];
  if (provider?.package === pkg && provider.declare) return [];
  const why = provider?.package === pkg ? "it names no step that takes them (provides.human.declare)" : "it does not answer the human step here (provides.human)";
  return [`${MANIFEST_FILE}: tasks: this app's work is ${pkg}'s (worker:), which takes no kinds of work an app declares: ${why}`];
}

/** Hand the kinds of work an app on a package declares to that package's
 *  `declare` step. `run` runs one of its steps as strut's own call, in its
 *  package, and answers the step's output. */
export async function declareToPackage(
  run: (type: string, pkg: string, input: HumanDeclare) => Promise<unknown>,
  provider: HumanProvider | undefined,
  app: string,
  manifest: AppManifest,
): Promise<DeclaredTaskTypes> {
  const problems = packageTaskProblems(manifest, provider);
  if (problems.length) throw new Error(problems.join("; "));
  const step = provider!.declare!;
  const out = humanDeclared.safeParse(await run(step, provider!.package, { app, title: manifest.title, tasks: (manifest.tasks ?? {}) as HumanDeclare["tasks"] }));
  if (!out.success) throw new Error(`${step} answered something that is not { created, changed } — ${out.error.issues.map((i) => `${i.path.join(".") || "answer"}: ${i.message}`).join("; ")}`);
  return out.data;
}

/** Of the task types these apps' manifests declare, the names `types` lacks
 *  or holds turned off, sorted; undefined when they declare none. An app on
 *  a package (`worker:`) is left out: its kinds of work are the package's. */
export function appTypesMissing(manifests: ReadonlyArray<AppManifest | null | undefined>, types: ReadonlyArray<Pick<TaskType, "name" | "enabled">>): string[] | undefined {
  const names = new Set(manifests.flatMap((m) => (m?.worker ? [] : Object.keys(m?.tasks ?? {}))));
  if (!names.size) return undefined;
  return [...names].filter((n) => !types.find((t) => t.name === n)?.enabled).sort();
}

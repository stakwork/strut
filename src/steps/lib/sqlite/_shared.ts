import { z } from "zod";
import type { DatabaseSync } from "node:sqlite";
import type { StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import type { AppsCapability } from "../../../apps/apps.js";
import { stripSql, type BatchStatement, type SqlParams } from "../../../apps/data.js";

/**
 * The `sqlite/*` steps (plans/apps.md §4.4) run SQL on an APP's own database
 * (src/apps/data.ts, `ctx.services.appDb`). WHICH one: `ctx.app`'s — a
 * page's `step_run`, a host's call of the app's tools, a run the app
 * launched — and then naming one (`app`) is refused, so a page never
 * reaches another app's file. With no `ctx.app` (a workflow of its own, an
 * agent granted `sqlite/*`), `app` names an app that exists.
 *
 * An app whose data is kept on a linked server (`data: { shared: true }`,
 * src/apps/shared-data.ts) has the call made there, as it came: `:actor` is
 * bound where it runs. Any other runs `here` on the file.
 */
export async function onAppDatabase<T>(ctx: StepContext<StrutCapabilities> | undefined, cfg: { app?: string } & Record<string, unknown>, type: string, here: (db: DatabaseSync) => T): Promise<T> {
  const { app, ...config } = cfg;
  const services = ctx?.services as (Partial<StrutCapabilities> & { apps?: AppsCapability }) | undefined;
  const dbs = services?.appDb;
  if (!dbs) throw new Error(`${type} needs the apps' databases (ctx.services.appDb): the standard strut server provides them`);
  if (ctx?.app && app !== undefined) {
    throw new Error(`${type}: \`app\` names a database, and this call runs for the app ${ctx.app.name}, which reaches its own alone — drop \`app\` (plans/apps.md §4.4)`);
  }
  const at = ctx?.app ?? (app ? { name: app } : undefined);
  if (!at) throw new Error(`${type} needs \`app\`, the app whose database it runs on (from an app's page or a run it launched, that app's own)`);
  if (!ctx?.app && services?.apps && !(await services.apps.manifestOf(at.name).catch(() => null))) throw new Error(`${type}: no app "${at.name}" on this strut server`);
  const there = await services?.sharedData?.call(at, type, config, ctx?.principal ?? ctx?.actor);
  return there ? (there.output as T) : here(await dbs.open(at.name, ctx?.app?.version));
}

export const paramsSchema = z
  .union([z.array(z.any()), z.record(z.string(), z.any())])
  .optional()
  .describe("Values the statement names: a list for `?`, an object for `:name` / `@name` / `$name`. A boolean is 1 or 0, `{ base64 }` a blob, any other object or list its JSON text. `:actor` and `:admin` are strut's: the caller's own actor (a page's viewer), and 1 when they are an admin.");

export const appSchema = z
  .string()
  .min(1)
  .optional()
  .describe("The app whose database this is — only where the call is not for an app already (a workflow of its own, an agent): an app's page and the runs it launched reach their own, and naming one is refused there.");

/** Who a statement runs for. */
export interface SqlCaller {
  actor?: string | undefined;
  /** They are an admin of this strut server. */
  admin?: boolean;
}

/** The caller as strut knows them: `admin` off the app door's word alone
 *  (`AppRef.admin`), which a run the page launched carries. */
export const callerOf = (ctx: StepContext<StrutCapabilities> | undefined): SqlCaller => ({ actor: ctx?.actor, admin: ctx?.app?.admin === true });

/** A statement naming `:actor` or `:admin` (`@`, `$`) gets the CALLER there,
 *  bound by strut: `actor` is a page's viewer, the person a host's call is
 *  for, a run's actor, NULL with none; `admin` is 1 for an admin at the
 *  app's page (and a run it launched), else 0. So the SQL itself says whose
 *  row is whose (`owner = :actor OR :admin`), whatever the page sends: a
 *  value the caller names `actor` or `admin` is replaced. Its other values go
 *  by name too. */
export function withCaller(sql: string, params: SqlParams | undefined, caller: SqlCaller): SqlParams | undefined {
  const named = new Set([...stripSql(sql).matchAll(/[:@$](actor|admin)\b/g)].map((m) => m[1]!));
  if (!named.size) return params;
  if (Array.isArray(params)) throw new Error(`a statement that names :${[...named][0]} takes its other values by name too (:name, in an object), not as a list`);
  return { ...(params ?? {}), ...(named.has("actor") ? { actor: caller.actor ?? null } : {}), ...(named.has("admin") ? { admin: caller.admin ? 1 : 0 } : {}) };
}

/** A batch's statements, each with its caller bound (`withCaller`). */
export function batchWithCaller(statements: readonly BatchStatement[], caller: SqlCaller): BatchStatement[] {
  return statements.map((s) => {
    const sql = typeof s === "string" ? s : s.sql;
    const params = withCaller(sql, typeof s === "string" ? undefined : s.params, caller);
    return params === undefined ? sql : { sql, params };
  });
}

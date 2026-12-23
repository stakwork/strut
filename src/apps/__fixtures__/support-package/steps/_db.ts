import type { DatabaseSync } from "node:sqlite";

/** The desk's database: the app the call or run is for (`ctx.app`). */
export async function deskDb(ctx: { app?: { name: string }; services?: unknown }): Promise<DatabaseSync> {
  const app = ctx.app?.name;
  const dbs = (ctx.services as { appDb?: { open(name: string): Promise<DatabaseSync> } } | undefined)?.appDb;
  if (!app || !dbs) throw new Error("the desk's steps run for its app");
  return dbs.open(app);
}

/** Support, as the call's bag holds it — or why this call cannot send. */
export function sphinxOf(ctx: { services?: unknown }): { send(dm: { id: string; to: string; text?: string }): Promise<{ id?: string; status: string }> } {
  const sphinx = (ctx.services as Record<string, any> | undefined)?.["sphinx"];
  if (!sphinx) throw new Error("no sphinx on this call's bag");
  return sphinx;
}

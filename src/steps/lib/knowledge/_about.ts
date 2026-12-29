import { z } from "zod";
import type { StrutCapabilities } from "../../../capabilities.js";
import { workflowOf, type CardField, type StepContext } from "../../../core.js";
import { graphCtx, namesOf } from "../graph/_shared.js";

/**
 * What a page is ABOUT: links from a Concept to the records it is about (the
 * job an event happened in, the apps under a goal), written by the two page
 * steps beside the page itself. A link says which records and nothing more;
 * the page's text says the rest.
 *
 * Which records: ones of this graph's own namespace, and in a dream's run
 * only those it was handed in that pass (`dream/changes`, each with what it
 * links to) or the page links to already. A ref read in some text is neither.
 */
export const aboutInput = z
  .array(z.string())
  .max(20)
  .optional()
  .describe("The records this Concept is about (a job, an app, an error), by their ref_ids as you were handed them: each becomes an ABOUT link from the Concept. Links it already has stay.");

/** Why each of these is not linked, by ref; empty when all may be. */
async function unlinkable(about: readonly string[], page: string | undefined, ctx: StepContext<StrutCapabilities>): Promise<Map<string, string>> {
  const b = await graphCtx(ctx);
  const { workflow, runId } = ctx.proposal?.by ?? { workflow: workflowOf(ctx), runId: ctx.runId };
  const handed = await ctx.services.knowledge?.handed(workflow, runId);
  const has = page ? (await b.reader.neighbors(page, { edge_types: ["ABOUT"], direction: "forward", limit: 1000 }).catch(() => null))?.edges.map((e) => e.target) : undefined;
  const out = new Map<string, string>();
  for (const ref of new Set(about)) {
    if (has?.includes(ref)) continue;
    const node = ref === page ? null : await b.reader.getNode(ref).catch(() => null);
    const raw = node && (await b.tx((tx) => b.nodeEngine.readRaw(tx, node.ref_id)));
    if (!raw) out.set(ref, "no such record");
    else if (raw.props["namespace"] !== b.namespace) out.set(ref, "it is kept in another namespace");
    else if (handed && !handed.has(ref)) out.set(ref, "not a record you were handed");
  }
  return out;
}

const said = (no: ReadonlyMap<string, string>) => [...no].map(([ref, why]) => `${ref} (${why})`).join("; ");

/** The answer to a call whose card would offer a link that is not to be
 *  made, or undefined: refused before a person is asked. */
export async function aboutRefused(about: readonly string[] | undefined, page: string | undefined, ctx: StepContext<StrutCapabilities>): Promise<Record<string, unknown> | undefined> {
  const no = about?.length ? await unlinkable(about, page, ctx) : undefined;
  return no?.size ? { status: "refused", note: `Nothing written: \`about\` takes the refs of records you were handed. Not one of them: ${said(no)}. Call again without ${no.size === 1 ? "it" : "them"}.` } : undefined;
}

/** A page step's answer with its links written: only after a write that
 *  landed, never beside one that was refused, skipped or is waiting. */
export async function withAbout<T>(out: T, page: string | undefined, about: readonly string[] | undefined, ctx: StepContext<StrutCapabilities>): Promise<T> {
  const status = out && typeof out === "object" ? (out as { status?: unknown }).status : undefined;
  if (!page || !about?.length || (status !== "Success" && status !== "Warning")) return out;
  const b = await graphCtx(ctx);
  const linked: string[] = [];
  const failed = await unlinkable(about, page, ctx);
  for (const ref of new Set(about)) {
    if (failed.has(ref)) continue;
    try {
      await b.edges.write({ edge: "ABOUT", source_ref_id: page, target_ref_id: ref, ...(ctx.actor ? { created_by: ctx.actor } : {}) });
      linked.push(ref);
    } catch (err) {
      failed.set(ref, err instanceof Error ? err.message : String(err));
    }
  }
  // On the same object: what it reports as read hangs off it.
  return Object.assign(out as object, {
    ...(linked.length ? { about: linked } : {}),
    ...(failed.size ? { about_failed: `Not linked: ${said(failed)}. The Concept itself was written.` } : {}),
  }) as T;
}

/** The card's line for them, by name. */
export async function aboutField(about: readonly string[] | undefined, ctx: StepContext<StrutCapabilities>): Promise<CardField[]> {
  if (!about?.length) return [];
  const names = await namesOf(ctx, [...about]).catch(() => new Map<string, string>());
  return [{ label: "About", value: about.map((ref) => names.get(ref) ?? ref).join(", ") }];
}

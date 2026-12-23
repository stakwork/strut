import { z } from "zod";
import type { StrutCapabilities } from "../../../capabilities.js";
import type { CardField, StepContext } from "../../../core.js";
import { graphCtx, namesOf } from "../graph/_shared.js";

/**
 * What a page is ABOUT: links from a Concept to the records it is about (the
 * job an event happened in, the apps under a goal), written by the two page
 * steps beside the page itself. A link says which records and nothing more;
 * the page's text says the rest.
 */
export const aboutInput = z
  .array(z.string())
  .max(20)
  .optional()
  .describe("The records this Concept is about (a job, an app, an error), by their ref_ids: each becomes an ABOUT link from the Concept. Links it already has stay.");

/** A page step's answer with its links written: only after a write that
 *  landed, never beside one that was refused, skipped or is waiting. */
export async function withAbout<T>(out: T, page: string | undefined, about: readonly string[] | undefined, ctx: StepContext<StrutCapabilities>): Promise<T> {
  const status = out && typeof out === "object" ? (out as { status?: unknown }).status : undefined;
  if (!page || !about?.length || (status !== "Success" && status !== "Warning")) return out;
  const b = await graphCtx(ctx);
  const linked: string[] = [];
  const failed: string[] = [];
  for (const ref of new Set(about)) {
    try {
      if (ref === page || !(await b.reader.getNode(ref))) throw new Error("no such node");
      await b.edges.write({ edge: "ABOUT", source_ref_id: page, target_ref_id: ref, ...(ctx.actor ? { created_by: ctx.actor } : {}) });
      linked.push(ref);
    } catch (err) {
      failed.push(`${ref} (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  // On the same object: what it reports as read hangs off it.
  return Object.assign(out as object, {
    ...(linked.length ? { about: linked } : {}),
    ...(failed.length ? { about_failed: `Not linked: ${failed.join("; ")}. The Concept itself was written.` } : {}),
  }) as T;
}

/** The card's line for them, by name. */
export async function aboutField(about: readonly string[] | undefined, ctx: StepContext<StrutCapabilities>): Promise<CardField[]> {
  if (!about?.length) return [];
  const names = await namesOf(ctx, [...about]).catch(() => new Map<string, string>());
  return [{ label: "About", value: about.map((ref) => names.get(ref) ?? ref).join(", ") }];
}

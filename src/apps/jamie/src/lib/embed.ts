// What a Jamie inside another app decides without drawing anything
// (components/JamieEmbed.tsx).
import type { ConversationTurn } from "./types";

/** `full` fills its container; the other two fold away: `left-sidebar` to a
 *  message bar, `right-drawer` to a button. */
export type JamieLayout = "full" | "left-sidebar" | "right-drawer";

/** What a folded Jamie shows: `none` when the app opens it itself. */
export type JamieTrigger = "bar" | "button" | "none";

/** Where in the app the person is: a chip over the composer, and told to Jamie. */
export type JamiePlace = string | { label: string; detail?: string };

export function placeOf(place: JamiePlace | null | undefined): { label: string; detail?: string; line: string } | null {
  const { label, detail } = typeof place === "string" ? { label: place, detail: undefined } : (place ?? { label: "", detail: undefined });
  const name = label.trim();
  const more = detail?.trim();
  if (!name) return null;
  return { label: name, ...(more ? { detail: more } : {}), line: more ? `${name}: ${more}` : name };
}

/** A message the app sends itself (`useJamie().ask`), waiting for its chat's
 *  thread to send it. */
export interface JamieAsk {
  id: number;
  session: string;
  prompt: string;
  /** Told to Jamie with this message, beside the panel's own `context`. */
  context?: string;
  /** The graph node a new chat is about (its ref_id). */
  about?: string;
}

/** The chat an app names by its own id ("card-12"), by strut's full one
 *  (`app/<app>/<viewer>/card-12`), or that one itself. */
export const sameChat = (full: string, named: string): boolean => full === named || full.endsWith(`/${named}`);

const SETTLED = new Set(["success", "error", "cancelled", "stale"]);

/** The turns that ended since the last look: `known` holds the ones already
 *  told, and those that had ended when the chat was first read. */
export function newlySettled(turns: readonly ConversationTurn[], known: ReadonlySet<string>): ConversationTurn[] {
  return turns.filter((t) => SETTLED.has(t.status) && !known.has(t.runId));
}

/** A link's address as an app's `renderLink` reads it: of the app's own kind
 *  (`canvas://…`) too, never one that runs or draws what it holds. */
export function appLinkUrl(url: string): string {
  try {
    return ["javascript:", "vbscript:", "data:"].includes(new URL(url, "https://app.invalid").protocol) ? "" : url;
  } catch {
    return "";
  }
}

/** A link's address in Jamie's own words: one that opens Peel
 *  (`peel://…`) is kept, for the host to hand over (`ui/open-link`);
 *  any other as `known` reads it. */
export function peelLinkOr(url: string, known: (url: string) => string): string {
  return /^peel:\/\//i.test(url) ? url : known(url);
}

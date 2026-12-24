// "Test these changes" (TestChanges): a chat's page cards, and what Jamie is
// asked to test them. Pure; tested by src/apps/jamie.test.ts.
import type { ProposalBrief } from "./types";

/** The cards a chat changes pages with. */
const PAGE_STEPS = new Set(["knowledge/edit-page", "knowledge/add-page"]);

/** A page card still in play: waiting, or accepted and applied. A card a
 *  newer one replaced, or one rejected or failed, changes nothing. */
export function isPageCard(p: Pick<ProposalBrief, "step" | "status"> & { replacedBy?: unknown }): boolean {
  return PAGE_STEPS.has(p.step) && (p.status === "pending" || p.status === "applied") && !p.replacedBy;
}

/** What Jamie is asked: the chat by its id (so a copy of someone else's
 *  chat names theirs), and the amount the person gave, the test's budget. */
export function testChangesPrompt(chat: string, usd: number): string {
  return `Test the page changes from the chat ${chat} on past work: the pages without them against the pages with them. Spend up to $${usd}.`;
}

/** The bar's label for how many knowledge graph changes are in the chat. */
export function testChangesLabel(count: number): string {
  return count === 1 ? "Test this knowledge graph change" : `Test ${count} knowledge graph changes`;
}

/** An amount a person typed, as dollars: positive, at most two decimals; else null. */
export function amountOf(text: string): number | null {
  const n = Number(text.trim().replace(/^\$/, ""));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
}

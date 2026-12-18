// Where a server no index can read at its address (a desktop) keeps its
// packages (plans/store-keeps-the-file.md fix 3a): there, going public is
// Put on the store, one press per package (components/PackagesPanel.tsx), and
// the first press also asks that store to keep this server's packages
// (`POST /publisher/listings { index, keep: true }`). The store line
// (components/ListingLines.tsx) then shows where its sends stand. Tested in
// kept-store.test.ts.

/** A line of `GET /publisher/listings`, as much of it as is read here. */
export interface StoreLine {
  index: string;
  requests?: string;
  listed: boolean;
  kept?: boolean;
  asked?: { status: string; keep?: boolean };
}

/**
 * The store a server keeps its packages on: the line it is kept on or
 * waiting for (`asked`), else the first followed index that takes requests,
 * which the first Put on the store asks. `null` on a server an index can read
 * (`reachable`): Make public and List on, as before — and on one that follows
 * no index strut.
 */
export function keptStoreOf<L extends StoreLine>(r: { listings: L[]; reachable: boolean }): { line: L; asked: boolean } | null {
  if (r.reachable) return null;
  const kept = r.listings.find((l) => (l.listed && l.kept) || (l.asked?.keep && (l.asked.status === "listed" || l.asked.status === "pending")));
  if (kept) return { line: kept, asked: true };
  const first = r.listings.find((l) => l.requests);
  return first ? { line: first, asked: false } : null;
}

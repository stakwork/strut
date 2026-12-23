/**
 * A worker's level (plans/worker-progress.md): XP is their lifetime earnings
 * here in sats (the ledger's `payeeEarned`), and a level is a threshold on it.
 * Every worker starts at Level 1 (0 sats). The first level-ups come quickly —
 * 1k (Level 2), 2.5k (Level 3), 5k (Level 4) sats — then a ladder of round
 * numbers from 10k at Level 5: 12k, 15k, 20k, 25k, 30k, 40k, 50k, 60k, 80k,
 * and ten times as much every ten levels (100k at 15, 1M at 25, 1 BTC at 45).
 * The last level is every bitcoin there will ever be (21 million), out of
 * reach on purpose. Shown, never used to grant work: who may take which task
 * type stays the grants, tests and standing.
 */

/** The first level-ups, sats: quick wins before the ladder. */
const FIRST = [1_000, 2_500, 5_000] as const;
/** Where the ladder starts, sats. */
const LADDER_SATS = 10_000;
/** The steps within each ten levels of the ladder, as multiples of where the ten start. */
const STEPS = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8] as const;
/** Where the last level starts: 21,000,000 BTC in sats. */
export const TOP_SATS = 21_000_000 * 100_000_000;

/** Where each level starts, sats, index = level - 1: 0 for Level 1, the first
 *  level-ups, the ladder while it stays under TOP_SATS, then TOP_SATS itself as
 *  the last level. */
export const LEVEL_SATS: readonly number[] = Object.freeze(levels());
/** The last level (1-based). */
export const TOP_LEVEL = LEVEL_SATS.length;

function levels(): number[] {
  const out: number[] = [0, ...FIRST];
  for (let i = 0; ; i++) {
    const sats = Math.round(LADDER_SATS * STEPS[i % STEPS.length]! * 10 ** Math.floor(i / STEPS.length));
    if (sats >= TOP_SATS) break;
    out.push(sats);
  }
  out.push(TOP_SATS);
  return out;
}

export interface Level {
  level: number;
  /** Where this level starts, sats. */
  fromSats: number;
  /** Where the next starts, sats; absent at the top. */
  toSats?: number;
}

/** The level `sats` of lifetime earnings reach (starts at Level 1). */
export function levelOf(sats: number): Level {
  const s = Number.isFinite(sats) ? Math.max(0, sats) : 0;
  let i = 0;
  while (i + 1 < LEVEL_SATS.length && LEVEL_SATS[i + 1]! <= s) i++;
  return { level: i + 1, fromSats: LEVEL_SATS[i]!, ...(i + 1 < LEVEL_SATS.length ? { toSats: LEVEL_SATS[i + 1]! } : {}) };
}

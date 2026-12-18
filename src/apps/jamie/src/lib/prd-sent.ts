// Client-side persistence for Requirements cards after Go is pressed:
// 1. Remembers "Go pressed" immediately in browser storage (and `app/state`)
//    so leaving and returning to the chat before `run/launch` completes or
//    `job/get` refreshes still shows the card as Sent.
// 2. Records the IDs of requirements, decisions, and questions submitted on
//    that Go, so if a later turn re-delivers an unfinished `prd.json`, the
//    card stays Sent unless the re-delivery actually introduces a brand-new
//    unanswered requirement, decision, or question.
import type { Prd } from "@strut/kit/folds";

export interface SubmittedPrdIds {
  requirements: string[];
  decisions: string[];
  questions: string[];
}

export interface SentPrdRecord {
  /** The card version (`ThreadCards` count) when Go was pressed. */
  version: number;
  /** The delivering runId when Go was pressed, when known. */
  runId?: string;
  /** IDs of all items present on the card when Go was pressed. */
  submitted: SubmittedPrdIds;
  /** Epoch ms when Go was pressed. */
  at: number;
}

export const PRD_SENT_STORAGE_PREFIX = "jamie:prd-sent:";
export const PRD_SENT_STATE_PREFIX = "prdSent:";
export const PRD_SENT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export const prdSentStorageKey = (job: string, path: string): string => `${PRD_SENT_STORAGE_PREFIX}${job}:${path}`;
export const prdSentStateKey = (job: string, path: string): string => `${PRD_SENT_STATE_PREFIX}${job}:${path}`;

export function submittedPrdIds(prd: Prd): SubmittedPrdIds {
  return {
    requirements: prd.requirements.map((r) => r.id),
    decisions: prd.decisions.map((d) => d.id),
    questions: prd.questions.map((q) => q.id),
  };
}

export function makeSentPrdRecord(prd: Prd, version: number, runId?: string, now = Date.now()): SentPrdRecord {
  return {
    version,
    ...(runId ? { runId } : {}),
    submitted: submittedPrdIds(prd),
    at: now,
  };
}

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

export function parseSentPrdRecord(raw: unknown): SentPrdRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o["version"] !== "number" || !Number.isFinite(o["version"])) return null;
  if (typeof o["at"] !== "number" || !Number.isFinite(o["at"])) return null;
  if (o["runId"] !== undefined && typeof o["runId"] !== "string") return null;
  const sub = o["submitted"];
  if (!sub || typeof sub !== "object" || Array.isArray(sub)) return null;
  const s = sub as Record<string, unknown>;
  if (!isStringArray(s["requirements"]) || !isStringArray(s["decisions"]) || !isStringArray(s["questions"])) return null;
  return {
    version: o["version"],
    ...(typeof o["runId"] === "string" && o["runId"] ? { runId: o["runId"] } : {}),
    submitted: {
      requirements: s["requirements"],
      decisions: s["decisions"],
      questions: s["questions"],
    },
    at: o["at"],
  };
}

/** Pick the newer of two sent records (by version, then timestamp). */
export function newerSentPrdRecord(a: SentPrdRecord | null, b: SentPrdRecord | null): SentPrdRecord | null {
  if (!a) return b;
  if (!b) return a;
  if (a.version !== b.version) return a.version > b.version ? a : b;
  return a.at >= b.at ? a : b;
}

/** Does `prd` introduce any brand-new unanswered requirement, decision, or
 *  question whose id was not already submitted in `submitted`? */
export function prdHasNewAsk(prd: Prd, submitted: SubmittedPrdIds): boolean {
  const reqs = new Set(submitted.requirements);
  const decs = new Set(submitted.decisions);
  const qs = new Set(submitted.questions);
  return (
    prd.requirements.some((r) => r.status === "proposed" && !reqs.has(r.id)) ||
    prd.decisions.some((d) => d.chosen === null && !decs.has(d.id)) ||
    prd.questions.some((q) => q.answer === null && !qs.has(q.id))
  );
}

/** True when a previously recorded Go already covers this card:
 *  - same version & runId (e.g. left and returned before `job/get` refreshed),
 *  - or a later turn re-delivered the card without introducing any brand-new
 *    unanswered requirement, decision, or question. */
export function sentPrdCovers(
  prd: Prd | null,
  version: number,
  runId: string | undefined,
  record: SentPrdRecord | null,
): boolean {
  if (!record) return false;
  if (record.version > version) return true;
  if (record.version === version && (!record.runId || !runId || record.runId === runId)) return true;
  if (!prd) return false;
  return !prdHasNewAsk(prd, record.submitted);
}

export type MinimalStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function defaultStorage(): MinimalStorage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readSentPrd(job: string, path: string, storage: MinimalStorage | null = defaultStorage()): SentPrdRecord | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(prdSentStorageKey(job, path));
    return raw ? parseSentPrdRecord(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

export function writeSentPrd(
  job: string,
  path: string,
  record: SentPrdRecord | null,
  storage: MinimalStorage | null = defaultStorage(),
): void {
  if (!storage) return;
  try {
    const key = prdSentStorageKey(job, path);
    if (record) storage.setItem(key, JSON.stringify(record));
    else storage.removeItem(key);
  } catch {
    // Storage full or unavailable.
  }
}

/** Keys in `app/state` under `PRD_SENT_STATE_PREFIX` older than `PRD_SENT_TTL_MS`. */
export function staleSentPrds(state: Record<string, unknown>, now: number): string[] {
  const stale: string[] = [];
  for (const [k, v] of Object.entries(state)) {
    if (!k.startsWith(PRD_SENT_STATE_PREFIX)) continue;
    const rec = parseSentPrdRecord(v);
    if (!rec || now - rec.at > PRD_SENT_TTL_MS) stale.push(k);
  }
  return stale;
}

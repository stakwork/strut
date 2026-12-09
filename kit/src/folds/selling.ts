/** SELLING (plans/paid-runs.md §2, specs/API.md §17.1): the public view's
 *  record as the `strut/selling` app edits it — one price per workflow up
 *  front, everything else behind the row's settings, and the apps anyone
 *  may open. Each edit returns a new record, the rest of it (Concept trees,
 *  node types) untouched, so the page saves the whole record as `PUT
 *  /public-view` takes it. Pure. */

export interface SellingRunnable {
  kind: "workflow" | "step";
  name: string;
  /** Dollars a run; 0 when absent. */
  base?: number;
  /** Times what the run cost; 0 when absent. Needs `capUsd`. */
  markup?: number;
  /** The most one run may spend, in dollars. */
  capUsd?: number;
  /** The spend the owner carries per UTC day, in dollars. */
  dailyCapUsd?: number;
  results?: "output" | "run";
  attachments?: boolean;
}

export type SignInMethod = "sphinx" | "key" | "lnurl" | "nostr" | "ticket";

export interface SellingVisitors {
  signIn: SignInMethod[];
  visitorKey?: "domain";
  limits?: { writesPerDay?: number; launchesPerDay?: number };
}

/** An app in the public view, as the record keeps it: its name, and the
 *  steps a visitor's page may call. */
export interface SellingApp {
  name: string;
  reads?: string[];
  domains?: string[];
}

/** The record (`GET /public-view`'s `surface`): the parts this app edits,
 *  and whatever else it holds, kept as it came. */
export interface SellingSurface {
  workflows: Array<{ name: string; runs?: boolean }>;
  runnable: SellingRunnable[];
  apps?: SellingApp[];
  visitors?: SellingVisitors;
  [key: string]: unknown;
}

/** `GET /public-view/runnable` for a workflow. */
export interface SellingItemInfo {
  can: { spends: boolean; acts: boolean; code: boolean };
  costs: { days: number; runs: number; measured: number; average: number; highest: number };
  input?: boolean;
  owner?: string;
  principal?: string;
  wallet: boolean;
  gateway: boolean;
}

/** A markup the usage switch starts at: half again what the run cost. */
export const DEFAULT_MARKUP = 1.5;
/** The daily cap a workflow that calls a model starts with when made public free. */
export const DEFAULT_DAILY_CAP_USD = 5;

const copy = (s: SellingSurface): SellingSurface => JSON.parse(JSON.stringify(s)) as SellingSurface;
const isWorkflow = (name: string) => (r: SellingRunnable) => r.kind === "workflow" && r.name === name;

export const sameSurface = (a: SellingSurface, b: SellingSurface): boolean => JSON.stringify(a) === JSON.stringify(b);

/** The workflow rows, in order: `before`'s (a row switched off stays where it
 *  was until the page reloads), then each workflow the record runs or shows. */
export function sellingRows(s: SellingSurface, before: readonly string[] = []): string[] {
  const out = [...before];
  const add = (n: string) => {
    if (!out.includes(n)) out.push(n);
  };
  for (const r of s.runnable) if (r.kind === "workflow") add(r.name);
  for (const w of s.workflows) add(w.name);
  return out;
}

/** The workflow's runnable item, or undefined when anyone may not run it. */
export const runnableOf = (s: SellingSurface, name: string): SellingRunnable | undefined => s.runnable.find(isWorkflow(name));

/** Anyone may run it, or not. On, it starts from `defaults`; off, its price goes with it. */
export function setPublic(s: SellingSurface, name: string, on: boolean, defaults: Partial<SellingRunnable> = {}): SellingSurface {
  const next = copy(s);
  next.runnable = next.runnable.filter((r) => !isWorkflow(name)(r));
  if (on) next.runnable.push({ ...defaults, kind: "workflow", name });
  return next;
}

function editItem(s: SellingSurface, name: string, fn: (r: SellingRunnable) => SellingRunnable): SellingSurface {
  const next = copy(s);
  next.runnable = next.runnable.map((r) => (isWorkflow(name)(r) ? fn(r) : r));
  return next;
}

export type PriceField = "base" | "markup" | "capUsd" | "dailyCapUsd";

/** One number set, or left out (`undefined`: the box is empty). */
export function setPrice(s: SellingSurface, name: string, field: PriceField, value: number | undefined): SellingSurface {
  return editItem(s, name, (r) => {
    const { [field]: _old, ...rest } = r;
    return value === undefined ? rest : { ...rest, [field]: value };
  });
}

/** A per-run cap for a run that costs up to `highest`: twice that, a whole dollar, $1 at least. */
export const defaultCapUsd = (highest = 0): number => Math.max(1, Math.ceil(highest * 2));

/** The ⇄ switch: price + usage, or the flat price alone. Usage needs a
 *  per-run cap, so switching it on sets one when there is none. */
export function setUsage(s: SellingSurface, name: string, on: boolean, highest?: number): SellingSurface {
  return editItem(s, name, (r) => {
    if (!on) {
      const { markup: _m, ...rest } = r;
      return rest;
    }
    return { ...r, markup: r.markup ?? DEFAULT_MARKUP, capUsd: r.capUsd ?? defaultCapUsd(highest) };
  });
}

export const usesUsage = (r: SellingRunnable | undefined): boolean => (r?.markup ?? 0) > 0;

/** What anyone sees of it: how it's built, and its past runs (which come with how it's built). */
export function shownOf(s: SellingSurface, name: string): { definition: boolean; runs: boolean } {
  const w = s.workflows.find((x) => x.name === name);
  return { definition: !!w, runs: !!w?.runs };
}

export function setShown(s: SellingSurface, name: string, what: "definition" | "runs", on: boolean): SellingSurface {
  const next = copy(s);
  const at = next.workflows.find((w) => w.name === name);
  if (what === "definition") {
    if (on && !at) next.workflows.push({ name });
    if (!on) next.workflows = next.workflows.filter((w) => w.name !== name);
    return next;
  }
  if (on) {
    if (at) at.runs = true;
    else next.workflows.push({ name, runs: true });
  } else if (at) {
    delete at.runs;
  }
  return next;
}

export function setResults(s: SellingSurface, name: string, results: "output" | "run"): SellingSurface {
  return editItem(s, name, (r) => {
    const { results: _old, ...rest } = r;
    return results === "run" ? { ...rest, results } : rest;
  });
}

export function setAttachments(s: SellingSurface, name: string, on: boolean): SellingSurface {
  return editItem(s, name, (r) => {
    const { attachments: _old, ...rest } = r;
    return on ? { ...rest, attachments: true } : rest;
  });
}

/** A setting behind the row's settings differs from its default: the dot on its icon. */
export function hasHiddenSettings(s: SellingSurface, name: string): boolean {
  const r = runnableOf(s, name);
  const shown = shownOf(s, name);
  return shown.definition || shown.runs || r?.results === "run" || r?.attachments === true || r?.dailyCapUsd !== undefined || (!usesUsage(r) && r?.capUsd !== undefined);
}

export const isPricedItem = (r: SellingRunnable): boolean => (r.base ?? 0) > 0 || (r.markup ?? 0) > 0;

const micros = (dollars: number | undefined) => Math.round((dollars ?? 0) * 1_000_000);

/** The credit a buyer needs to start a run: base + markup × the per-run cap. */
export function reserveUsd(r: SellingRunnable): number {
  return (micros(r.base) + Math.round((r.markup ?? 0) * micros(r.capUsd))) / 1_000_000;
}

/** What a new public workflow starts with: a daily cap when it calls a model,
 *  since a free one that does is refused without one. */
export function newItemDefaults(info: SellingItemInfo | undefined): Partial<SellingRunnable> {
  return info?.can.spends ? { dailyCapUsd: DEFAULT_DAILY_CAP_USD } : {};
}

/** What the save would refuse, said first, in the page's words. */
export function sellingHints(r: SellingRunnable, info: SellingItemInfo | undefined): string[] {
  const out: string[] = [];
  if (usesUsage(r) && r.capUsd === undefined) out.push("Charging for usage needs the most one run may spend.");
  if (!info) return out;
  if (info.input === false) out.push("It declares no input, so strangers can't run it yet.");
  if (isPricedItem(r) && !info.wallet) out.push("Set up a wallet on Earnings to charge, or make it free.");
  if (info.can.spends) {
    if (!info.owner && !info.principal) out.push("It calls a model and has no owner to pay for strangers' runs.");
    if (!isPricedItem(r) && r.dailyCapUsd === undefined) out.push("Free and it calls a model: set the most you cover in a day.");
  }
  return out;
}

/** What running it reaches, as the page's chips say it. */
export function canWords(can: SellingItemInfo["can"]): string[] {
  const out = [can.spends ? "calls a model" : "", can.acts ? "changes things outside" : "", can.code ? "runs code" : ""].filter(Boolean);
  return out.length ? out : ["only reads"];
}

// ── Public apps (plans/public-surface.md §2) ────────────────────────────────

/** One line of what making an app public brings into view: added with the
 *  app when `checked`; `note` is what it shows anyone. */
export interface SellingNeedLine {
  name: string;
  checked: boolean;
  note: string;
}

/** `GET /public-view/needs?app=`. */
export interface SellingAppNeeds {
  app?: { name: string; version: string; title: string };
  workflows: Array<SellingNeedLine & { runs: boolean }>;
  steps: SellingNeedLine[];
  reads: SellingNeedLine[];
  concepts: SellingNeedLine[];
}

/** The record with the app and every line it brings (`checked`) added: what
 *  an admin's yes to `app/make-public` adds, the server's `withNeeds`
 *  (src/public-view.ts), held equal by src/apps/selling.test.ts. It only adds. */
export function addApp(s: SellingSurface, needs: SellingAppNeeds): SellingSurface {
  const next = copy(s);
  if (needs.app) {
    const reads = needs.reads.filter((r) => r.checked).map((r) => r.name);
    const apps = (next.apps ??= []);
    const at = apps.find((a) => a.name === needs.app!.name);
    if (at) at.reads = [...new Set([...(at.reads ?? []), ...reads])];
    else apps.push({ name: needs.app.name, ...(reads.length ? { reads } : {}) });
  }
  for (const w of needs.workflows) {
    if (!w.checked) continue;
    const at = next.workflows.find((x) => x.name === w.name);
    if (at) at.runs = at.runs || w.runs || undefined;
    else next.workflows.push({ name: w.name, ...(w.runs ? { runs: true } : {}) });
  }
  const named = (key: "steps" | "concepts", lines: SellingNeedLine[]) => {
    const list = (next[key] ??= []) as string[];
    for (const l of lines) if (l.checked && !list.includes(l.name)) list.push(l.name);
  };
  named("steps", needs.steps);
  named("concepts", needs.concepts);
  for (const w of next.workflows) if (!w.runs) delete w.runs;
  return next;
}

/** The record without the app. What came into view with it stays. */
export function removeApp(s: SellingSurface, name: string): SellingSurface {
  const next = copy(s);
  next.apps = (next.apps ?? []).filter((a) => a.name !== name);
  return next;
}

/** What making the app public shows anyone, a line each, as the Public view
 *  tab words it (src/public-view.ts `needLine`): a line that is not added
 *  says so. */
export function appBrings(needs: SellingAppNeeds): string[] {
  return [...needs.workflows, ...needs.reads, ...needs.steps, ...needs.concepts].map((l) => (l.checked ? `${l.name} — ${l.note}` : `${l.name} — not added: ${l.note}`));
}

// ── Who may sign in (plans/app-repos.md §5) ─────────────────────────────────

export const SIGN_IN_METHODS: ReadonlyArray<{ method: SignInMethod; label: string; note?: string }> = [
  { method: "sphinx", label: "The Sphinx app", note: "Same person on every app you share." },
  { method: "key", label: "Any browser, no invite needed", note: "Anyone can sign up from a browser. Invite links work either way." },
  { method: "lnurl", label: "Any Lightning wallet", note: "Scan a QR code (LNURL-auth)." },
  { method: "nostr", label: "A Nostr browser extension" },
  { method: "ticket", label: "Your own website", note: "For developers: another server vouches for its users." },
];

/** Strut's defaults when the record names none (src/visitors.ts, src/public-surface.ts). */
export const VISITOR_DEFAULT_LIMITS = { writesPerDay: 1000, launchesPerDay: 100 } as const;
export const DEFAULT_SIGN_IN: readonly SignInMethod[] = ["sphinx", "key"];

export function visitorsOf(s: SellingSurface): SellingVisitors {
  return s.visitors ?? { signIn: [...DEFAULT_SIGN_IN] };
}

/** The record with `visitors` kept as strut keeps it: the default absent, no
 *  sign-in `{ signIn: [] }`, so an unchanged record compares equal. */
function withVisitors(s: SellingSurface, v: SellingVisitors): SellingSurface {
  const { visitors: _old, ...rest } = copy(s);
  const signIn = SIGN_IN_METHODS.map((m) => m.method).filter((m) => v.signIn.includes(m));
  if (!signIn.length) return { ...rest, visitors: { signIn } } as SellingSurface;
  const domain = v.visitorKey === "domain";
  const limits = v.limits && Object.keys(v.limits).length ? v.limits : undefined;
  if (!domain && !limits && signIn.length === DEFAULT_SIGN_IN.length && DEFAULT_SIGN_IN.every((m) => signIn.includes(m))) return rest as SellingSurface;
  return { ...rest, visitors: { signIn, ...(domain ? { visitorKey: "domain" as const } : {}), ...(limits ? { limits } : {}) } } as SellingSurface;
}

export function setSignIn(s: SellingSurface, method: SignInMethod, on: boolean): SellingSurface {
  const v = visitorsOf(s);
  return withVisitors(s, { ...v, signIn: on ? [...new Set([...v.signIn, method])] : v.signIn.filter((m) => m !== method) });
}

export function setVisitorKey(s: SellingSurface, domain: boolean): SellingSurface {
  const { visitorKey: _k, ...v } = visitorsOf(s);
  return withVisitors(s, domain ? { ...v, visitorKey: "domain" } : v);
}

export function setVisitorLimit(s: SellingSurface, field: keyof typeof VISITOR_DEFAULT_LIMITS, value: number | undefined): SellingSurface {
  const v = visitorsOf(s);
  const limits = { ...(v.limits ?? {}) };
  if (value === undefined) delete limits[field];
  else limits[field] = value;
  return withVisitors(s, { ...v, limits });
}

/** The Visitors card's closed line: how they sign in, and the runs a day. */
export function visitorsLine(s: SellingSurface): string {
  const v = visitorsOf(s);
  if (!v.signIn.length) return "no sign-in: every visitor is anonymous";
  const how = SIGN_IN_METHODS.filter((m) => v.signIn.includes(m.method)).map((m) => (m.method === "sphinx" ? "Sphinx" : m.label.toLowerCase()));
  return `sign in with ${how.join(", ")} · ${v.limits?.launchesPerDay ?? VISITOR_DEFAULT_LIMITS.launchesPerDay} runs a day each`;
}

/** A number box's text as a value: blank or not a number yet is none. */
export function typedNumber(text: string): number | undefined {
  if (text.trim() === "") return undefined;
  const n = Number(text);
  return Number.isFinite(n) ? n : undefined;
}

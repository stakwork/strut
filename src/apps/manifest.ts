/**
 * `app.yaml` — the manifest of an APP (plans/apps.md §1.1): what the build
 * reads at every build and the publish keeps on the version. Shape-checked
 * here with zod, the way a workflow's `input:` block is, so a bad manifest
 * is a build error a model can read (`manifest.ts: grants.steps[1]: …`),
 * never a document that fails later.
 *
 * `grants` is what the app may reach through `step_run` (§5): the
 * workflows it may read, launch and cancel (`run/*`), the step types it may
 * call, its own SQLite file, the schedules it may set. `data.graph` is the
 * node and edge types it declares (§4.3) — parsed and kept here, checked
 * against the graph at every build and registered at publish
 * (./graph-types.ts), and the only types a page may write. `csp.resourceDomains` are the only
 * places beyond `data:` and `blob:` the document may load an image, a font
 * or a media file from (§9), and the only ones the host loads a picture
 * from for the page (`useImages`, web/src/host-images.ts): the frame's own
 * request carries no Referer, which a map's tile server asks for. They are
 * also the only hosts a `live-video` app's page may connect to, to join a
 * room there.
 * `wallet` is the Lightning wallet connection
 * the app asks the person's host for (plans/app-payments.md §4,
 * specs/WALLET.md §5): a REQUEST the person grants or narrows in their host,
 * which nothing here grants. `permissions` is what the host's frame grants
 * the page beyond what every app gets (§9) — motion sensors, the camera,
 * geolocation, live video — only to a version that names them. `hosts` is which host
 * key may call which of the app's tools (`hostsSchema`). Every app already gets
 * what a game needs (fullscreen, pointer lock, the gamepad, the wake lock).
 * `screenshots` are images in the app's own directory that the package
 * store shows beside its title (src/packages/detail.ts): never loaded by
 * the app, never part of the document. `tasks` are the task types the app
 * answers, each with the part of it that is the app's (`appTasksSchema`).
 * Nothing else is declared: an app has
 * no `connectDomains` — it talks to the world through a workflow (a
 * `live-video` app's room servers are its `resourceDomains`).
 */
import { readFile } from "node:fs/promises";
import { pathInside } from "../links.js";
import { z } from "zod";
import { loadYaml } from "../yaml.js";

/** The manifest file's name in the directory. */
export const MANIFEST_FILE = "app.yaml";

/** `string | number | boolean | date | json`, `?`-suffixed when optional. */
const ATTR_RE = /^(string|number|boolean|date|json)\??$/;
export const attributeType = z.string().regex(ATTR_RE, "an attribute is string | number | boolean | date | json, with ? for optional");

/** The keys of a type declaration that take a list of attribute names. */
export const TYPE_LISTS = ["search", "key", "find_by"] as const;

/** One declared node type: its attributes, plus `search`, the fields the
 *  graph indexes for words and meaning, `key`, the fields that identify a
 *  node — two nodes with the same key values are one node (default
 *  `[name]`; `name` is every type's, declared or not) — and `find_by`, the
 *  fields `graph/find` filters it by, each kept in an index
 *  (docs/graph.md "Types looked up by a field"). */
export const graphTypeSchema = z
  .record(z.string(), z.union([attributeType, z.array(z.string())]))
  .superRefine((spec, ctx) => {
    for (const [k, v] of Object.entries(spec)) {
      if (Array.isArray(v) && !(TYPE_LISTS as readonly string[]).includes(k)) {
        ctx.addIssue({ code: "custom", path: [k], message: "only `search` (the attributes the graph indexes), `key` (the attributes that identify a node) and `find_by` (the attributes graph/find filters by) take a list" });
      }
      if (!Array.isArray(v) && (TYPE_LISTS as readonly string[]).includes(k)) {
        ctx.addIssue({ code: "custom", path: [k], message: `\`${k}\` is a list of attribute names, so it cannot be an attribute itself` });
      }
    }
    for (const list of TYPE_LISTS) {
      const names = spec[list];
      if (!Array.isArray(names)) continue;
      for (const f of names) {
        if (list !== "search" && f === "name") continue;
        if (!(f in spec) || Array.isArray(spec[f])) ctx.addIssue({ code: "custom", path: [list], message: `${list} names "${f}", which is not an attribute of this type` });
      }
    }
    if (Array.isArray(spec["key"]) && spec["key"].length === 0) ctx.addIssue({ code: "custom", path: ["key"], message: "key needs at least one attribute (leave it out for [name])" });
  });

export const grantsSchema = z
  .object({
    /** The app's ROUTINES: `run/*` on these — read runs, launch, cancel. */
    workflows: z.array(z.string().min(1)).default([]),
    /** Step types (globs allowed, as `agentTools` takes them). */
    steps: z.array(z.string().min(1)).default([]),
    /** `sqlite/*` on the app's own database (§4.4). */
    sqlite: z.boolean().default(false),
    /** `automation/*` on these workflows' schedules. */
    automations: z.array(z.string().min(1)).default([]),
  })
  .strict();

/** The wallet contract's lists (`@strut/kit/wallet`: REQUESTABLE_METHODS,
 *  NOTIFICATION_TYPES, RENEWAL_PERIODS). Copied, since the engine does not
 *  load the kit at run time; build.test.ts holds them equal. */
export const WALLET_REQUESTABLE_METHODS = [
  "pay_invoice", "pay_keysend", "make_invoice", "lookup_payment", "lookup_invoice", "get_budget",
  "get_balance", "list_transactions", "pay_lightning_address",
] as const;
export const WALLET_NOTIFICATION_TYPES = ["payment_received", "payment_sent", "payment_failed"] as const;
export const WALLET_RENEWAL_PERIODS = ["never", "daily", "weekly", "monthly", "yearly"] as const;

/** `wallet:` — NWC-08's connection request fields, amounts in msat. */
export const walletRequestSchema = z
  .object({
    /** The methods the app cannot work without: granted all, or the person declines. */
    request_methods: z.array(z.enum(WALLET_REQUESTABLE_METHODS)).min(1, "request_methods needs at least one method"),
    /** Methods the person may grant or leave out. */
    optional_request_methods: z.array(z.enum(WALLET_REQUESTABLE_METHODS)).optional(),
    notification_types: z.array(z.enum(WALLET_NOTIFICATION_TYPES)).optional(),
    /** msat per period, fees included. */
    max_amount: z.number().int().positive().optional(),
    renewal_period: z.enum(WALLET_RENEWAL_PERIODS).optional(),
    /** Unix seconds; null for none. */
    expires_at: z.number().int().positive().nullable().optional(),
  })
  .strict()
  .superRefine((w, ctx) => {
    if (w.renewal_period !== undefined && w.max_amount === undefined) {
      ctx.addIssue({ code: "custom", path: ["renewal_period"], message: "renewal_period needs max_amount" });
    }
  });

/** The account widget's corners and styles (`@strut/kit/visitor`:
 *  ACCOUNT_CORNERS, ACCOUNT_STYLES). Copied like the wallet's lists;
 *  build.test.ts holds them equal. */
export const ACCOUNT_CORNERS = ["top-left", "top-right", "bottom-left", "bottom-right"] as const;
export const ACCOUNT_STYLES = ["pill", "handle", "none"] as const;

/** `account:` — where strut draws the visitor's account widget over the
 *  app by default (`handle` starts collapsed). Defaults: top-right, pill.
 *  `style: none`: strut draws none over this app, which then draws its own
 *  sign-out and wallet. A declaration, fixed per version and said on the
 *  Make-public card (src/public-view.ts): never a page's call while it runs. */
export const accountSchema = z
  .object({
    corner: z.enum(ACCOUNT_CORNERS).default("top-right"),
    style: z.enum(ACCOUNT_STYLES).default("pill"),
  })
  .strict();

/**
 * `permissions:` — what an app's frame is granted beyond what every app
 * gets (plans/apps.md §9). The host (web/src/frame-permissions.ts
 * `frameAttributes`, and Hive's and Peel's frames) adds each to the frame's
 * `allow` before the document loads:
 *
 * - `motion` — `devicemotion` / `deviceorientation` (tilt controls); Chrome
 *   does not ask the person, and motion can be read to guess what they
 *   type, so only an app that asks gets it
 * - `camera`, `geolocation` — MCP Apps' own resource permissions, by their
 *   names; the browser still asks the person, naming the host, not the app.
 *   The HOST takes the photo and reads the position for the page
 *   (`useCamera`, `useLocation`): Chrome refuses a sandboxed frame the
 *   camera, WebKit refuses it the location
 * - `live-video` — the page joins a live video room itself (`<LiveVideo />`,
 *   @strut/kit): its document may connect to its `csp.resourceDomains`
 *   (build.ts `cspFor`), the room's server among them (`parseManifest`
 *   refuses the permission with none). Adds nothing to the frame's `allow`
 */
export const DECLARED_PERMISSIONS = ["motion", "camera", "geolocation", "live-video"] as const;
/** Every app's already, so listing them changes nothing: a game's
 *  (`fullscreen`, `pointer-lock`, `gamepad`, `wake-lock`, granted to every
 *  app since 2026-11-10) and MCP Apps' `microphone` and `clipboard-write`.
 *  Accepted so a manifest written to these names still builds, and dropped. */
export const EVERY_APP_PERMISSIONS = ["fullscreen", "pointer-lock", "gamepad", "wake-lock", "microphone", "clipboard-write"] as const;
/** Every name `permissions:` accepts. */
export const APP_PERMISSIONS = [...DECLARED_PERMISSIONS, ...EVERY_APP_PERMISSIONS] as const;
export type AppPermission = (typeof DECLARED_PERMISSIONS)[number];

const isDeclared = (p: string): p is AppPermission => (DECLARED_PERMISSIONS as readonly string[]).includes(p);

export const permissionsSchema = z
  .array(
    z.string().refine((p) => (APP_PERMISSIONS as readonly string[]).includes(p), {
      error: (iss) =>
        iss.input === "vibrate"
          ? `"vibrate" is not a permission: browsers block navigator.vibrate in a cross-origin frame, and no frame attribute turns it on — play a tap or a buzz with useHaptics() from @strut/kit, which every app has`
          : `"${String(iss.input)}" is not a permission an app can declare — one of ${DECLARED_PERMISSIONS.join(", ")} (${EVERY_APP_PERMISSIONS.join(", ")} are every app's already)`,
    }),
  )
  // What the version asks for beyond every app's, once each.
  .transform((ps) => [...new Set(ps.filter(isDeclared))]);

/** A host's name, as `STRUT_HOST_KEYS` names it (auth.ts `HOST_NAME`, an
 *  account's kind in src/people.ts). Copied: the web build imports this
 *  file, and neither of those. */
const HOST_NAME = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * `hosts:` — which HOST (plans/people-and-hosts.md §3: a program that brings
 * people to strut, named by its key in `STRUT_HOST_KEYS`) may call which of
 * this app's tools, as the person who spoke: `step_run { app, type, config }`
 * on `POST /mcp`, at the app's live version. `unlinked: true` lets an
 * account nobody linked be the caller, as its key's own actor. Only a
 * person's publish and strut's seeds may write it; a model's keeps the
 * active version's or less: ./apps.ts `refusedGrants`.
 */
export const hostsSchema = z
  .record(
    z.string(),
    z
      .object({
        /** The step types the host may call (globs as `grants.steps` takes them). */
        steps: z.array(z.string().min(1)).min(1, "steps names at least one tool the host may call"),
        /** An account nobody linked may be the caller. */
        unlinked: z.boolean().optional(),
      })
      .strict(),
  )
  .superRefine((hosts, ctx) => {
    for (const name of Object.keys(hosts)) {
      if (!HOST_NAME.test(name)) ctx.addIssue({ code: "custom", path: [name], message: `"${name}" is not a host's name: a host is named as STRUT_HOST_KEYS names it, lowercase letters, digits and -` });
    }
  });
export type AppHosts = z.infer<typeof hostsSchema>;

/** The image types a screenshot may be: raster only, so a store can serve
 *  one to anyone with nothing in it that runs. */
export const SCREENSHOT_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
/** At most this many, each at most this big. */
export const SCREENSHOTS_MAX = 8;
export const SCREENSHOT_MAX_BYTES = 2 * 1024 * 1024;

/** A screenshot's path inside the app: relative, forward slashes, never
 *  leaving the directory, one of `SCREENSHOT_TYPES`. Undefined when it is. */
export function screenshotPathProblem(file: string): string | undefined {
  if (file.startsWith("/") || file.includes("\\") || file.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
    return `"${file}" is not a path inside the app (relative, forward slashes, no . or ..)`;
  }
  const dot = file.lastIndexOf(".");
  if (dot < 0 || !SCREENSHOT_TYPES[file.slice(dot).toLowerCase()]) return `"${file}" is not a ${Object.keys(SCREENSHOT_TYPES).join(", ")} image`;
  return undefined;
}

/** `screenshots:` — a path, or `{ file, caption }`; kept as the second. */
export const screenshotsSchema = z
  .array(
    z.union([
      z.string().min(1),
      z.object({ file: z.string().min(1), caption: z.string().max(200).optional() }).strict(),
    ]),
  )
  .max(SCREENSHOTS_MAX, `at most ${SCREENSHOTS_MAX} screenshots`)
  .transform((xs) => xs.map((x) => (typeof x === "string" ? { file: x } : x)))
  .superRefine((xs, ctx) => {
    for (const [i, x] of xs.entries()) {
      const problem = screenshotPathProblem(x.file);
      if (problem) ctx.addIssue({ code: "custom", path: [i], message: problem });
    }
  });
export type AppScreenshot = { file: string; caption?: string };

/** What an app declares of a task type: the fields that are its own — the
 *  words workers read, the answer and files its page sends, how its page
 *  takes a task, how long a lease and a task last. The rest of a type (on or
 *  off, who may take it, its pay, limits, tests, copies) is an admin's. */
export const APP_TASK_FIELDS = ["title", "intro", "answer", "attachments", "pick", "leaseSeconds", "withinHours"] as const;

/** Text in one language, or `{ en, es }` — a task type's title and intro. */
const localText = z.union([z.string(), z.record(z.string(), z.string())]);

/**
 * `tasks:` — the task types the app answers, by name (src/tasks/app-types.ts).
 * On the task store each holds only `APP_TASK_FIELDS` (`appTasksOnTheStore`,
 * on the manifest's schema); their checks are the task store's, run at every
 * build. A publish makes a new type turned off and invite-only, and sets
 * these fields on one this app's type already holds, leaving the admin's
 * alone. A name another app's type holds does not build. An app on a
 * package (`worker:`) may write more: its block is handed to that package
 * as written, which says what an app may write (`keep`, `start`,
 * say).
 */
export const appTasksSchema = z.record(
  z.string(),
  z.looseObject({
    title: localText.optional(),
    intro: localText.optional(),
    /** The answer's shape, a JSON Schema in the subset strut checks. */
    answer: z.record(z.string(), z.unknown()).optional(),
    /** The files a worker sends with an answer: `{ max, min, types }`. */
    attachments: z.record(z.string(), z.unknown()).optional(),
    /** Workers pick their task from a list (the page calls `task/next { task }`). */
    pick: z.boolean().optional(),
    leaseSeconds: z.number().optional(),
    withinHours: z.number().optional(),
  }),
);
export type AppTasks = z.infer<typeof appTasksSchema>;

/** An app on the task store (no `worker:`) declares only `APP_TASK_FIELDS`:
 *  each other key of a type, one issue per type. */
function appTasksOnTheStore(m: { worker?: string | undefined; tasks?: AppTasks | undefined }, ctx: z.core.$RefinementCtx): void {
  if (m.worker) return;
  for (const [name, fields] of Object.entries(m.tasks ?? {})) {
    const extra = Object.keys(fields).filter((k) => !(APP_TASK_FIELDS as readonly string[]).includes(k));
    if (extra.length) {
      ctx.addIssue({
        code: "custom",
        path: ["tasks", name],
        message: `${extra.join(", ")}: an app declares a task type's ${APP_TASK_FIELDS.join(", ")} — whether it is on, who takes it and what it pays are an admin's, in the Workers app`,
      });
    }
  }
}

export const manifestSchema = z
  .object({
    title: z.string().min(1),
    description: z.string().optional(),
    /** A lucide icon name. */
    icon: z.string().optional(),
    /** Images of the app the package store shows (`screenshotsSchema`). */
    screenshots: screenshotsSchema.optional(),
    /** ADMIN-ONLY (specs/API.md §14.14): the app is an admin's — left out of
     *  `GET /apps` and its version's files refused to anyone short of full
     *  scope (a member's session, a person token, a peer). It hides the app;
     *  what the app may do is still its grants and its steps' own checks. */
    admin: z.boolean().optional(),
    /** The box's WORKERS APP (./workers-app.ts): the admin's page over the
     *  task store, where Support keeps its tables and a waiting task opens.
     *  Honoured on an installed package's `admin: true` app, which takes
     *  the place of `strut/workers` (strut's own until 2026-12); on any
     *  other app it means nothing. */
    workers: z.boolean().optional(),
    /** The entry module; its default export is the root component. */
    entry: z.string().min(1).default("src/App.tsx"),
    grants: grantsSchema.default({ workflows: [], steps: [], sqlite: false, automations: [] }),
    /** The hosts that may call the app's tools, and which (`hostsSchema`). */
    hosts: hostsSchema.optional(),
    data: z
      .object({
        graph: z
          .object({
            types: z.record(z.string().regex(/^[A-Z][A-Za-z0-9_]*$/, "a node type is CapitalizedLikeThis"), graphTypeSchema).default({}),
            /** `[Source, EDGE_TYPE, Target]` triples. */
            edges: z.array(z.tuple([z.string(), z.string().regex(/^[A-Z][A-Z0-9_]*$/, "an edge type is UPPER_SNAKE"), z.string()])).default([]),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    wallet: walletRequestSchema.optional(),
    /** Where the visitor's account widget sits by default. */
    account: accountSchema.optional(),
    /** The package whose worker steps answer this page (its strut.yaml's
     *  `provides.worker`): strut's worker screen (strut/views' WorkerPage,
     *  the kit's worker hooks), the account widget and its withdraw sheet
     *  call `<package>/<job>` where they call `task/<job>`, and the app
     *  grants those. Written into the document (`<meta name="strut-worker">`).
     *  It also lets that package's own code reach every channel of this app,
     *  derived names included (`channel/send` / `channel/derive` with `app`). */
    worker: z.string().regex(/^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/, "worker: names a package, publisher/name").optional(),
    /** Browser features the frame grants beyond every app's (`DECLARED_PERMISSIONS`). */
    permissions: permissionsSchema.optional(),
    csp: z
      .object({
        /** Origins the document may load images, fonts and media from; the
         *  only hosts strut's page loads a picture from for it; and, for a
         *  `live-video` app, the hosts the page may connect to (a room's server). */
        resourceDomains: z.array(z.string().regex(/^https:\/\/[^\s'";]+$/, "a resource domain is an https:// origin")).default([]),
      })
      .strict()
      .optional(),
    /** The task types the app answers (`appTasksSchema`). */
    tasks: appTasksSchema.optional(),
  })
  .strict()
  .superRefine(appTasksOnTheStore);

export type AppManifest = z.infer<typeof manifestSchema>;
export type AppGrants = AppManifest["grants"];

/** `grants.steps`, `grants.workflows`, … issues as one line each — what a
 *  build error and a model read. */
export function formatManifestIssues(issues: z.core.$ZodIssue[]): string[] {
  return issues.map((i) => {
    const path = i.path.map((p) => (typeof p === "number" ? `[${p}]` : `.${String(p)}`)).join("").replace(/^\./, "");
    return `${MANIFEST_FILE}: ${path ? `${path}: ` : ""}${i.message}`;
  });
}

export type ManifestResult = { ok: true; manifest: AppManifest } | { ok: false; errors: string[] };

/** Parse and check manifest TEXT. */
export function parseManifest(text: string): ManifestResult {
  let raw: unknown;
  try {
    raw = loadYaml(text);
  } catch (err) {
    return { ok: false, errors: [`${MANIFEST_FILE}: not valid YAML — ${err instanceof Error ? err.message : String(err)}`] };
  }
  if (raw === null || raw === undefined) return { ok: false, errors: [`${MANIFEST_FILE}: empty — it needs at least a title`] };
  if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false, errors: [`${MANIFEST_FILE}: must be a mapping (title: …, grants: …)`] };
  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, errors: formatManifestIssues(parsed.error.issues) };
  const m = parsed.data;
  // Declared edges name declared types.
  const errors: string[] = [];
  for (const [i, [s, , t]] of (m.data?.graph?.edges ?? []).entries()) {
    for (const end of [s, t]) if (!m.data?.graph?.types[end]) errors.push(`${MANIFEST_FILE}: data.graph.edges[${i}]: "${end}" is not a declared type`);
  }
  // Live video joins rooms only on servers the app declares.
  if (m.permissions?.includes("live-video") && !m.csp?.resourceDomains.length) {
    errors.push(`${MANIFEST_FILE}: permissions: live-video joins rooms only on servers the app declares — list each room server's origin (https://…) under csp.resourceDomains`);
  }
  return errors.length ? { ok: false, errors } : { ok: true, manifest: m };
}

/** Read and check the manifest in an app directory. */
export async function readManifest(dir: string): Promise<ManifestResult> {
  let text: string;
  let path: string;
  try {
    path = pathInside(dir, MANIFEST_FILE);
  } catch (err) {
    return { ok: false, errors: [`${MANIFEST_FILE}: ${err instanceof Error ? err.message : String(err)}`] };
  }
  try {
    text = await readFile(path, "utf-8");
  } catch (err: any) {
    if (err?.code === "ENOENT") return { ok: false, errors: [`${MANIFEST_FILE}: not found — an app is a directory with an app.yaml at its top`] };
    throw err;
  }
  return parseManifest(text);
}

/**
 * `task/set-type` (plans/human-steps.md §9.8): the builder ASKS for a task
 * type, an ADMIN says yes. The pieces the step, its door and its tests
 * share:
 *
 * - `typeChangeInput`: the step's input — the name and the fields to change,
 *   as `PUT /tasks/types/:name` takes them — every field checked as the store
 *   checks it (the answer's shape by `answerSchemaProblem`, the tests and
 *   copies rules and the files an answer carries by their own checks), so a bad shape is refused to the
 *   model before any proposal is made.
 * - `mergeType`: the change merged over the type when there is one (ruled,
 *   §9.12): a field left out keeps its value, and a `tests` or `copies`
 *   object is merged over the type's own rules. A new type with no `answer`
 *   takes the empty object (`EMPTY_ANSWER`: a files-only task).
 * - `createTaskTypes`: `ctx.services.taskTypes` on the shared bag (§9.2) —
 *   `list()` (each type with its open tasks, how many workers hold it and
 *   its answers over the last week), the card's two reads, and `save`,
 *   which opens only for an ACCEPTED `task/set-type` proposal on disk for
 *   that name and that input, the admin's edits included, and saves the type
 *   with that admin as `changedBy`. It grants no worker, deletes no type and
 *   changes no worker: those are a person's, in the Workers app.
 * - `typeCard`: the card (`describe`). It reads a type's rules, never a
 *   test: no expected answer is on it.
 */
import { z } from "zod";
import type { CardField, ProposalDescription } from "../core.js";
import type { Proposal } from "../proposals.js";
import type { LocalText, OwnerView } from "./tasks.js";
import type { AccountEntry } from "../payments/accounts.js";
import { answerSchemaProblem } from "./answer-schema.js";
import { copiesRuleOf } from "./task-copies.js";
import { attachmentRuleOf, KEPT_FILES_MAX, type AttachmentRule } from "./answer-files.js";
import { MAX_ATTACHMENTS } from "../ai/attachments.js";
import { openPayProblem, openPayWarning, RuleProblem, sameJson, testRulesOf } from "./task-tests.js";
import {
  DEFAULT_MIN_INSPECT_SEC,
  MAX_MIN_INSPECT_SEC,
  MAX_PAY_MINUTES,
  normalizePaySchedule,
  payScheduleMaxSats,
  type PaySchedule,
} from "./pay-schedule.js";
import { DEFAULT_HOLD_HOURS, PAY_ON, type CheckRule, type CopiesRule, type GradeRule, type LimitRule, type OnGroupSubmitRule, type RoundRule, type StandingRule, type TaskType, type TestRules } from "./task-store.js";
import {
  DEFAULT_LEASE_SECONDS,
  DEFAULT_WITHIN_HOURS,
  HOLD_HOURS_MAX,
  HOLD_HOURS_MIN,
  INTRO_MAX,
  LEASE_SECONDS_MAX,
  PAY_SATS_MAX,
  PAY_UNIT_MAX,
  TYPE_NAME_MAX,
  TYPE_NAME_RE,
  TYPE_TITLE_MAX,
  WITHIN_HOURS_MAX,
  type TasksCapability,
  type TaskTypeInput,
  type TypeNumbers,
} from "./tasks.js";

export const SET_TYPE_STEP = "task/set-type";

/** A new type's answer when none is given: no fields (files only). */
export const EMPTY_ANSWER = { type: "object", properties: {} } as const;

/** A grader is checked when the type is saved (the registry's); here only
 *  the rules' shape. */
const shapeOnly = (): undefined => undefined;

/** A rule's check, its refusal as the field's issue. */
function ruleIssue(c: z.RefinementCtx, check: () => unknown): void {
  try {
    check();
  } catch (err) {
    if (!(err instanceof RuleProblem)) throw err;
    c.addIssue({ code: "custom", message: err.message });
  }
}

/** An object field a model sent as JSON TEXT (it did, twice, for `answer`):
 *  parsed, so the field's own check reads the object. Text that does not
 *  parse is left as it is, for that check's own refusal. */
function fromJsonText(v: unknown): unknown {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

/** The step's input: what `PUT /tasks/types/:name` takes, the name beside
 *  it, every field optional but `app`, each checked as the store checks it. */
export const typeChangeInput = z.object({
  name: z
    .string()
    .max(TYPE_NAME_MAX)
    .regex(TYPE_NAME_RE, 'a task type\'s name is lowercase letters, digits, ".", "_" and "-", segments joined by "/"')
    .describe("The task type's name, as a `human` step's `task` names it (pet-match, acme/pet-match). An existing type is changed; a new name makes a new type."),
  title: z
    .union([z.string().max(TYPE_TITLE_MAX), z.record(z.string().regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]+)*$/), z.string().max(TYPE_TITLE_MAX))])
    .nullable()
    .optional()
    .describe("What workers call it, in their own language and words (\"Revisión de recibo\"): the name is ASCII, the title anything. A map `{ en: \"Scan book\", es: \"Escanear libro\" }` gives each worker their own language. Left out, a type keeps its title; null: none, and workers read its name."),
  intro: z
    .union([z.string().max(INTRO_MAX), z.record(z.string().regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]+)*$/), z.string().max(INTRO_MAX))])
    .nullable()
    .optional()
    .describe("Short \"how to do this well\" paragraph and example shown to workers before their first practice/task of this type. A string, or `{ en, es }` map. Left out, keeps existing; null clears it."),
  app: z.string().min(1).describe("The app that draws its tasks: the worker app, which must grant task/next and task/submit (task/* covers them)."),
  answer: z
    .preprocess(
      fromJsonText,
      z
        .any()
        .optional()
        .superRefine((v, c) => {
          if (v === undefined) return;
          const problem = answerSchemaProblem(v);
          if (problem) c.addIssue({ code: "custom", message: `answer: ${problem}` });
        }),
    )
    // The tool's JSON schema says "object", so the model sends one.
    .meta({ type: "object" })
    .describe(
      "The answer's shape, a JSON Schema in the subset strut checks: `type` on every schema; `properties` + `required`; `items`, `minItems`, `maxItems`; `enum`; `minimum`, `maximum`; `minLength`, `maxLength`; `title`, `description`. " +
        "An object of plain fields (text, numbers, yes or no, a pick from an enum) is drawn by strut/views' TaskForm; anything else needs the app's own view. Left out, a type keeps its shape, and a new type takes the empty object { type: \"object\", properties: {} }: a files-only task (photos and nothing else) needs no fields.",
    ),
  leaseSeconds: z.number().int().min(1).max(LEASE_SECONDS_MAX).optional().describe("How long a worker holds a task once taken, in seconds (600 for a new type)."),
  withinHours: z.number().positive().max(WITHIN_HOURS_MAX).optional().describe("How long a task may wait unanswered before it expires, in hours (72 for a new type); a `human` step may set its own."),
  enabled: z.boolean().optional().describe("false turns the type off: no new task of it, and its open tasks are not handed out and expire when due."),
  open: z
    .boolean()
    .optional()
    .describe(
      "true (a new type's default): any signed-in worker of the app who is not suspended or banned takes its tasks with no grant, qualifying first on its tests when it has them. false: invite-only, an admin grants each worker. " +
        "A PAID open type needs its tests on and at least `tests.qualify` (10 by default) of them ready, or the save is refused: make a new paid type invite-only, or unpaid, until an admin has made its tests.",
    ),
  starter: z
    .boolean()
    .optional()
    .describe(
      "true: a starter type (plans/onboarding.md), given with EVERY invite, whatever work the invite is for: the first-time run a new worker does before the work they were invited to. Always invite-only: true with `open` left out saves it with open false. false: no longer given with every invite. Left out, a type keeps what it had.",
    ),
  retake: z
    .boolean()
    .optional()
    .describe(
      "true: a worker may be handed one of its tasks AGAIN after they passed on it or let their time on it run out: work a person looks at, puts down and comes back to (an errand that takes hours). Never a task they already answered. Leave it out for work where what one worker gives up should go to someone else for good, which is the default; false turns it off.",
    ),
  pick: z
    .boolean()
    .optional()
    .describe(
      "true: its workers PICK their task. A worker's page lists every open task of it they could take, with what each asks (task/list), and takes the one they choose (task/next { task }): a board of errands, each different. Only for a type with no tests. Leave it out for work where a worker is handed the next task and sees no other, which is the default; false turns it off.",
    ),
  keep: z
    .boolean()
    .optional()
    .describe(
      "true: a KEPT type, for work a person does over hours or days and comes back to — a document scanned a page at a time, a long form. Its task has no timer and a worker holds any number of them, beside whatever else they do: the page saves the answer and files to it as they go (task/save, the kit's useKept), reads them back, and hands it in once (task/submit). One task is the whole piece of work, so its workflow gets every file in order from its `human` step. A handed-in answer that is sent back (a rejected verdict) is fixed in a new task started from it, its files copied. Only on a STANDING type (set `standing`), with no tests, copies, check or pick; `attachments.max` may then be up to 5000. Never model such work as one task a page: use this. Leave it out for a task answered in one go, which is the default; false turns it off.",
    ),
  payPer: z
    .enum(["file", "answer"])
    .nullable()
    .optional()
    .describe(
      'What `paySats` is for: "file", each file the answer carries (a page), so an answer of 200 pages earns 200 times paySats — only on a kept type (`keep`) that takes files; "answer" or null, the whole answer, the default. Left out, a type keeps what it had.',
    ),
  paySats: z
    .number()
    .min(0)
    .max(PAY_SATS_MAX)
    .optional()
    .refine((v) => v === undefined || Math.abs(v * 1000 - Math.round(v * 1000)) <= 1e-6, "paySats is sats to the msat (at most three decimals)")
    .describe("What one accepted answer earns its worker, in sats (0: unpaid, a new type's default). A rise is shown to the admin as a danger."),
  paySchedule: z
    .preprocess(
      fromJsonText,
      z
        .object({
          startSats: z.number().min(0).max(PAY_SATS_MAX).optional().describe("Credited once per lease after minInspectSec of verified active session, in sats."),
          minInspectSec: z.number().int().min(0).max(MAX_MIN_INSPECT_SEC).optional().describe(`Minimum verified active session seconds before startSats is earned (default ${DEFAULT_MIN_INSPECT_SEC}).`),
          perMinuteSats: z.number().min(0).max(PAY_SATS_MAX).optional().describe("Credited per minute of server-measured active control time, in sats."),
          maxMinutes: z.number().min(0).max(MAX_PAY_MINUTES).optional().describe("Maximum billable active minutes per lease."),
          bonusSats: z.number().min(0).max(PAY_SATS_MAX).optional().describe("Credited only when task/reply or staff/review sets verdict: \"ok\" (at most once per task), in sats."),
        })
        .strict()
        .nullable()
        .optional(),
    )
    .describe("Optional 3-part pay schedule: { startSats, minInspectSec?, perMinuteSats, maxMinutes, bonusSats } — start fee + capped server-measured active minutes + success bonus on OK. null clears it."),
  payUnit: z
    .union([z.string().max(PAY_UNIT_MAX), z.record(z.string().regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]+)*$/), z.string().max(PAY_UNIT_MAX))])
    .nullable()
    .optional()
    .describe("What one payout is for, shown beside pay on worker cards (e.g. \"page\" → \"50 sats / page\", \"photo\", \"item\"). A string, or `{ en, es }` map. Left out, keeps existing; null clears it (default: \"answer\")."),
  holdHours: z.number().min(HOLD_HOURS_MIN).max(HOLD_HOURS_MAX).optional().describe(`How long an earning waits before it can be withdrawn, in hours (${HOLD_HOURS_MIN} to ${HOLD_HOURS_MAX}; 0, no hold, for a new type).`),
  payOn: z
    .enum(PAY_ON)
    .nullable()
    .optional()
    .describe(
      "When a paid answer earns: \"answer\" (a new type's default), as it is handed in; \"ok\", only once it is marked OK — by staff's review, or by the workflow itself (task/reply's `verdict`) — so an answer marked rejected (a blurry photo, a duplicate, a retake) is never paid. Use \"ok\" whenever the workflow judges each answer. null: back to \"answer\".",
    ),
  limits: z
    .preprocess(
      fromJsonText,
      z
        .object({
          budgetSats: z.number().min(0).optional().describe("The most the type pays in all, in sats: once its answers' pay (and the pay of the tasks being worked) would pass it, no more of it is handed out. The person's budget in dollars: say it in sats and that the card shows dollars."),
          perWorkerDay: z.number().int().min(1).optional().describe("The most tasks of the type one worker takes in a UTC day. A cap in hours is this many at the pace the person expects (3 hours at ~20 s a task: 540)."),
          adjustSats: z.number().positive().optional().describe("The most the workflow pays one worker of one task beside the task's pay, in sats (task/adjust: a start fee, time, a bonus). Absent: the workflow pays no more than the task's pay."),
        })
        .strict()
        .nullable()
        .optional(),
    )
    .describe("The type's LIMITS, enforced by the server: { budgetSats?, perWorkerDay?, adjustSats? }. Use these for a budget, a daily cap or what a workflow may pay beside the task's pay: never build them into an app or a workflow. null: none."),
  tests: z
    .preprocess(
      fromJsonText,
      z
        .record(z.string(), z.any())
        .nullable()
        .optional()
        .superRefine((v, c) => ruleIssue(c, () => testRulesOf(v, shapeOnly))),
    )
    .describe("Test tasks mixed among its tasks to qualify and score workers: { rate, newRate, newTasks, qualify, window, minGraded, threshold, grade, gradeCapUsd }, merged over the type's own (or the defaults); null turns them off. The tests themselves are an admin's, in strut/workers."),
  copies: z
    .preprocess(
      fromJsonText,
      z
        .record(z.string(), z.any())
        .nullable()
        .optional()
        .superRefine((v, c) => ruleIssue(c, () => copiesRuleOf(v, shapeOnly))),
    )
    .describe("How many workers a `human` step may ask one task, each paid: { max, agree, compare, onDisagree }, merged over the type's own (or the defaults: 3, 2, \"equal\", \"more\"); null: one worker a task."),
  attachments: z
    .preprocess(
      fromJsonText,
      z
        .record(z.string(), z.any())
        .nullable()
        .optional()
        // The widest a type may have (a kept one's): the merged type is held to its own.
        .superRefine((v, c) => ruleIssue(c, () => attachmentRuleOf(v, KEPT_FILES_MAX))),
    )
    .describe("The files a worker sends with each answer — a photo of a document, a signed form: { max, min, types }, merged over the type's own (or the defaults: 1, 0, [\"image/*\", \"application/pdf\"]); max at most 10 (a kept type's, `keep`, at most 5000: its files arrive a few at a time), types media types (`image/*` a family); null: none. They are saved in the task's run, and the `human` step's output names them as `attachments`."),
  standing: z
    .preprocess(fromJsonText, z.object({ workflow: z.string().min(1) }).strict().nullable().optional())
    .describe("A STANDING type, for work a worker starts — a photo of something they found: { workflow }. A worker's ask makes the task whenever they like, any number of workers at once, and each answer starts `workflow`, whose FIRST step must be this type's `human` step (its show reading only input and params, no files). The workflow runs only once someone answers, billed to its owner. null: not standing — a `human` step in a run makes its tasks."),
  round: z
    .preprocess(fromJsonText, z.object({ workflow: z.string().min(1) }).strict().nullable().optional())
    .describe("A ROUND type, for work one for each item of a list — each shop, each page: { workflow }, the workflow whose run makes one task of this type for each item (its `human` step of this type, in a `foreach`). Name it so the person can send a round from Workers (Send a round, the items ticked) as well as by asking in the conversation. Never with standing. null: none named."),
  onGroupSubmit: z
    .preprocess(fromJsonText, z.object({ workflow: z.string().min(1) }).strict().nullable().optional())
    .describe("Workflow launched detached whenever a group of this task type transitions into `submitted`: { workflow }, receiving { type, group, status: \"submitted\", by, at }. null: none."),
  check: z
    .preprocess(fromJsonText, z.object({ step: z.string().min(1), config: z.record(z.string(), z.any()).optional() }).strict().nullable().optional())
    .describe(
      "A CHECK before an answer is accepted: { step, config? }, a sealed step run on each answer and its files the moment the worker sends it. " +
        '{ step: "grade/judge", config: { rubric } } has a model look at the answer and its photos against the task under `rubric` ("A sharp photo of one whole book page or its cover: no text cut off, nothing covering it"); `model` in config picks the model. ' +
        "One that fails is REFUSED with the check's reason, in the task's language: the worker keeps the task and sends it again, and nothing is saved, started or paid for it. " +
        "This is how pay waits on a check: a check a workflow runs after the answer comes too late, since an accepted answer is paid at once. Each answer costs one model call, billed to this server. null: none.",
    ),
  owner: z
    .string()
    .min(1)
    .nullable()
    .optional()
    .describe("Who OWNS the type and pays for its tasks: an owner whose account is open on this server. Each task's pay for every answer it may ask is set aside from the owner's balance when the task is made (a task the balance cannot cover is refused, `insufficient_funds`), and charged as answers are accepted. Left out, keeps the type's; null: the house's, paid from the wallet."),
});

/** What `task/set-type` asks, as its schema parsed it. */
export type TypeChange = z.infer<typeof typeChangeInput>;

/** A new ask built on the one still WAITING for the same name (its card not
 *  approved yet, so no type of that name exists): every field the ask
 *  leaves out is the waiting one's, `tests`, `copies` and `attachments`
 *  merged key by key (`null` turns one off), `standing` replaced — the type
 *  the person would get had they approved the first card and this one been
 *  a change of it. */
export function askOver(waiting: TypeChange, ask: TypeChange): TypeChange {
  const out: Record<string, unknown> = { ...waiting };
  for (const [k, v] of Object.entries(ask)) {
    if (v === undefined) continue;
    const was = (waiting as Record<string, unknown>)[k];
    out[k] = (k === "tests" || k === "copies" || k === "attachments") && isRecord(v) && isRecord(was) ? { ...was, ...v } : v;
  }
  return out as TypeChange;
}
/** The fields to change, without the name: what `save` takes. */
export type TypeFields = Omit<TypeChange, "name">;

/** A CUSTOMER's own task type (plans/task-owners.md): the step their
 *  assistant asks with, a card the customer accepts. */
export const SET_OWN_TYPE_STEP = "task/set-own-type";
/** What a customer never sets on their own type: who owns it, and what runs
 *  a workflow or a step on the server's say (a starter for every new worker,
 *  a standing or round workflow, a group's workflow, a check). An admin
 *  sets them, on `task/set-type`'s card or in the Workers app. */
export const ADMIN_TYPE_FIELDS = ["owner", "starter", "standing", "round", "onGroupSubmit", "check"] as const;
/** What a customer's own save takes: a type's fields, an admin's left out. */
export const ownTypeInput = typeChangeInput.omit({ owner: true, starter: true, standing: true, round: true, onGroupSubmit: true, check: true });
export type OwnTypeFields = Omit<z.infer<typeof ownTypeInput>, "name">;

/** Every field a type takes (`TaskTypeInput`, what `PUT /tasks/types/:name`
 *  saves) is one this step takes too: a field added there and not here
 *  fails to compile, so the assistant is never a field behind the Workers
 *  app (`starter` was, once). */
type FieldsMissed = Exclude<keyof TaskTypeInput, keyof TypeFields>;
const everyTypeField: [FieldsMissed] extends [never] ? true : FieldsMissed = true;
void everyTypeField;

/** One type as `list()` reads it: the type, without who saved it last
 *  (who is the staff's to read), with its open tasks, how many workers hold
 *  it, its answers in the last 7 days and its ready tests — where the store
 *  counts them (a host's own store may not). */
export type TaskTypeRow = Omit<TaskType, "changedBy" | "open"> & { open?: boolean; openTasks?: number; workers?: number; answeredWeek?: number; readyTests?: number };

/** `ctx.services.taskTypes` (plans/human-steps.md §9.2, §9.8). */
export interface TaskTypesCapability {
  /** Every type; on a CUSTOMER's view (`forPrincipal`), their own alone. */
  list(): Promise<TaskTypeRow[]>;
  /** What is wrong with the app a type names (`taskAppProblem`), or undefined. */
  appProblem(app: string): Promise<string | undefined>;
  /** Dollars per bitcoin now, or undefined when no rate can be read. */
  usdPerBtc(): Promise<number | undefined>;
  /** Saves `name` merged with `change` — only as the apply of an ACCEPTED
   *  `task/set-type` proposal for that very name and input, its admin as
   *  `changedBy`. */
  save(name: string, change: TypeFields, o: { proposal: string; actor?: string }): Promise<TaskType>;
  /** Each type's spend against its limits and what each worker did of it
   *  lately (`TasksCapability.numbers`), for the assistant to answer "how is
   *  it going"; [] where the store counts none. */
  report(q?: { type?: string; days?: number }): Promise<TypeNumbers[]>;
  /** Grants `worker` the type — only as the apply of an ACCEPTED
   *  `task/grant` proposal for that very input, an admin's. No worker named:
   *  the person who asked for it. */
  grant(input: { type: string; worker?: string }, o: { proposal: string }): Promise<{ worker: string; type: string; status: string; notice?: string }>;
  /** Saves a CUSTOMER's own type — only as the apply of an ACCEPTED
   *  `task/set-own-type` proposal for that very name and input, made by the
   *  customer: owned by them, never a name another customer or the house
   *  has, none of an admin's fields (`ADMIN_TYPE_FIELDS`), and no change of
   *  pay or copies while its tasks are open (their pay was set aside at the
   *  old one, and the house would pay the rest). */
  saveOwn(name: string, change: OwnTypeFields, o: { proposal: string }): Promise<TaskType>;
  /** The customer's own account: its balance and entries, newest first —
   *  on a customer's view (`forPrincipal`) alone. */
  account(o?: { before?: number; limit?: number }): Promise<{ owner: OwnerView; entries: AccountEntry[] }>;
  /** The door as `principal`'s run sees it (runner.ts `bindPrincipal`): a
   *  CUSTOMER lists and reports their own types alone, and reads their own
   *  account; anyone else sees every type, as before. */
  forPrincipal(principal: string): TaskTypesCapability;
}

/** `task/grant`'s step type: the record `grant` checks. */
export const GRANT_STEP = "task/grant";

export interface TaskTypesDeps {
  /** The store the staff routes hold: strut's own, or a host's. */
  tasks: Pick<TasksCapability, "types" | "setType"> & Partial<Pick<TasksCapability, "stats" | "numbers" | "grant" | "list">>;
  /** A proposal's record on disk, or null. */
  proposal(id: string): Promise<Proposal | null>;
  /** Whether `principal` is a CUSTOMER: a member whose account an admin
   *  opened. Left out: nobody is. */
  customer?(principal: string): Promise<boolean>;
  /** A customer's account and its entries (`OwnersService.get`). */
  account?(owner: string, o?: { before?: number; limit?: number }): Promise<{ owner: OwnerView; entries: AccountEntry[] }>;
  appProblem?(app: string): Promise<string | undefined>;
  usdPerBtc?(): Promise<number>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** `change` merged over `existing` (ruled, §9.12): what is left out keeps
 *  its value; `tests`, `copies` and `attachments` merge over the type's own
 *  rules, `standing`, `round` and `check` replace theirs, and `null` turns
 *  any of them off. A new
 *  type with no `answer` takes `EMPTY_ANSWER`. */
export function mergeType(
  name: string,
  existing: (Pick<TaskType, "title" | "intro" | "app" | "answer" | "leaseSeconds" | "withinHours" | "enabled" | "paySats" | "paySchedule" | "payUnit" | "holdHours" | "payOn" | "limits" | "tests" | "copies" | "attachments" | "standing" | "round" | "onGroupSubmit" | "check" | "starter" | "retake" | "pick" | "owner" | "keep" | "payPer"> & { open?: boolean }) | undefined,
  change: TypeFields,
): TaskTypeInput {
  // A new type with no shape given takes the empty object: a files-only
  // task (photos and nothing else) needs none.
  const answer = change.answer !== undefined ? change.answer : (existing?.answer ?? EMPTY_ANSWER);
  const rules = <T extends object>(was: T | undefined, given: Record<string, unknown> | null | undefined): Partial<T> | null | undefined =>
    given === undefined ? was : given === null ? null : ({ ...(was ?? {}), ...given } as Partial<T>);
  const out: TaskTypeInput = { app: change.app ?? existing?.app ?? "", answer };
  // A title is whole: given, it replaces; null clears it.
  const title = change.title === undefined ? existing?.title : change.title;
  if (title) out.title = title;
  const intro = change.intro === undefined ? existing?.intro : change.intro;
  if (intro) out.intro = intro;
  const leaseSeconds = change.leaseSeconds ?? existing?.leaseSeconds;
  const withinHours = change.withinHours ?? existing?.withinHours;
  const enabled = change.enabled ?? existing?.enabled;
  const starter = change.starter ?? existing?.starter;
  const retake = change.retake ?? existing?.retake;
  const pick = change.pick ?? existing?.pick;
  const keep = change.keep ?? existing?.keep;
  const payPer = change.payPer === undefined ? existing?.payPer : change.payPer;
  // A starter type is invite-only: turned on with `open` left out, it is saved closed.
  const open = change.open ?? (change.starter === true ? false : existing?.open);
  const paySchedule = change.paySchedule === undefined ? existing?.paySchedule : change.paySchedule === null ? null : { ...(existing?.paySchedule ?? {}), ...change.paySchedule };
  const paySats = paySchedule ? undefined : (change.paySats ?? existing?.paySats);
  const payUnit = change.payUnit === undefined ? existing?.payUnit : change.payUnit;
  const holdHours = change.holdHours ?? existing?.holdHours;
  // Limits merge key by key over the type's own; null turns them off.
  const limits = change.limits === undefined ? existing?.limits : change.limits === null ? null : { ...(existing?.limits ?? {}), ...change.limits };
  // New open paid types default to `payOn: "ok"` + qualifying tests on when
  // not explicitly specified (raw PUT /tasks/types/:name keeps its defaults).
  let scheduleMax = 0;
  if (paySchedule) {
    try {
      const normalized = normalizePaySchedule(paySchedule, PAY_SATS_MAX);
      scheduleMax = normalized ? payScheduleMaxSats(normalized) : 0;
    } catch {
      scheduleMax = 0;
    }
  }
  const isNewOpenPaid = !existing && (open ?? true) && ((paySats ?? 0) > 0 || scheduleMax > 0);
  // (A kept type has no tests: its one answer is read by its workflow.)
  const tests = rules<TestRules>(existing?.tests, change.tests !== undefined ? change.tests : isNewOpenPaid && !keep ? {} : undefined);
  const copies = rules<CopiesRule>(existing?.copies, change.copies);
  const attachments = rules<AttachmentRule>(existing?.attachments, change.attachments);
  if (leaseSeconds !== undefined) out.leaseSeconds = leaseSeconds;
  if (withinHours !== undefined) out.withinHours = withinHours;
  if (enabled !== undefined) out.enabled = enabled;
  if (open !== undefined) out.open = open;
  if (starter !== undefined) out.starter = starter;
  if (retake !== undefined) out.retake = retake;
  if (pick !== undefined) out.pick = pick;
  if (keep !== undefined) out.keep = keep;
  if (payPer !== undefined) out.payPer = payPer;
  if (paySats !== undefined) out.paySats = paySats;
  if (paySchedule !== undefined) out.paySchedule = paySchedule;
  if (payUnit) out.payUnit = payUnit;
  if (holdHours !== undefined) out.holdHours = holdHours;
  // When it pays is whole: given, it replaces; null is as answered.
  const payOn = change.payOn === undefined ? (existing ? existing.payOn : isNewOpenPaid && !paySchedule ? "ok" : undefined) : change.payOn;
  if (payOn !== undefined) out.payOn = payOn;
  if (limits !== undefined) out.limits = limits;
  if (tests !== undefined) out.tests = tests;
  if (copies !== undefined) out.copies = copies;
  if (attachments !== undefined) out.attachments = attachments;
  // Standing (§5.7) is whole: given, it replaces; null turns it off.
  const standing = change.standing === undefined ? existing?.standing : change.standing;
  if (standing !== undefined) out.standing = standing;
  // So is a round's workflow.
  const round = change.round === undefined ? existing?.round : change.round;
  if (round !== undefined) out.round = round;
  // And the group-submission hook workflow.
  const onGroupSubmit = change.onGroupSubmit === undefined ? existing?.onGroupSubmit : change.onGroupSubmit;
  if (onGroupSubmit !== undefined) out.onGroupSubmit = onGroupSubmit;
  // And the check (§5.6.7 c): its step and config together.
  const check = change.check === undefined ? existing?.check : change.check;
  if (check !== undefined) out.check = check;
  // Its owner is whole too: given, it replaces; null is the house.
  const owner = change.owner === undefined ? existing?.owner : change.owner;
  if (owner !== undefined) out.owner = owner;
  return out;
}

export function createTaskTypes(deps: TaskTypesDeps): TaskTypesCapability {
  const { tasks } = deps;
  const isCustomer = async (p: string) => (deps.customer ? deps.customer(p).catch(() => false) : false);
  const door: TaskTypesCapability = {
    async list() {
      const types = await tasks.types();
      const stats = typeof tasks.stats === "function" ? await tasks.stats().catch(() => undefined) : undefined;
      const counted = new Map((stats?.types ?? []).map((s) => [s.type, s]));
      return types.map((t) => {
        const { changedBy: _who, ...type } = t;
        const s = counted.get(t.name);
        return {
          ...type,
          ...(s ? { openTasks: s.waiting + s.working, workers: s.granted, answeredWeek: s.windows.week.answered, ...(s.readyTests === undefined ? {} : { readyTests: s.readyTests }) } : {}),
        };
      });
    },

    async appProblem(app) {
      return deps.appProblem ? deps.appProblem(app).catch(() => undefined) : undefined;
    },

    async usdPerBtc() {
      if (!deps.usdPerBtc) return undefined;
      const rate = await deps.usdPerBtc().catch(() => undefined);
      return typeof rate === "number" && Number.isFinite(rate) && rate > 0 ? rate : undefined;
    },

    async save(name, change, o) {
      // The door: an ACCEPTED proposal of this very step, only an admin's to
      // accept, for this name and this input — the admin's edits merged as
      // the decision merged them, parsed as the step parses them.
      const rec = typeof o?.proposal === "string" ? await deps.proposal(o.proposal) : null;
      const asked = rec ? { ...(isRecord(rec.input) ? rec.input : {}), ...(isRecord(rec.decision?.input) ? rec.decision.input : {}) } : {};
      const parsed = typeChangeInput.safeParse(asked);
      if (!rec || rec.step !== SET_TYPE_STEP || rec.status !== "accepted" || rec.approver !== "admin" || !parsed.success || !sameJson(parsed.data, { ...change, name })) {
        throw new Error(
          `set_type_needs_admin: saving the task type ${name} runs only as the apply of a proposal an admin accepted for it` +
            (rec ? ` (proposal ${rec.id} is ${rec.status}, for ${rec.step}${isRecord(rec.input) && typeof rec.input["name"] === "string" ? ` ${rec.input["name"]}` : ""})` : ""),
        );
      }
      const existing = (await tasks.types()).find((t) => t.name === name);
      const by = rec.decision?.by ?? o.actor;
      // Whoever asked for it and the admin who said yes hold a new
      // invite-only type from the start, to try it in the worker page.
      return tasks.setType(name, mergeType(name, existing, change), by, { holders: [rec.by.actor, by] });
    },

    async report(q = {}) {
      return typeof tasks.numbers === "function" ? tasks.numbers(q) : [];
    },

    async grant(input, o) {
      const rec = typeof o?.proposal === "string" ? await deps.proposal(o.proposal) : null;
      const asked = rec ? { ...(isRecord(rec.input) ? rec.input : {}), ...(isRecord(rec.decision?.input) ? rec.decision.input : {}) } : {};
      if (!rec || rec.step !== GRANT_STEP || rec.status !== "accepted" || rec.approver !== "admin" || !sameJson(asked, input)) {
        throw new Error(`grant_needs_admin: granting task type ${input.type} runs only as the apply of a task/grant proposal an admin accepted for it`);
      }
      if (typeof tasks.grant !== "function") throw new Error("task/grant: this server's task store grants no worker here");
      const worker = input.worker ?? rec.by.actor;
      if (!worker) throw new Error("task/grant: no worker named, and the proposal has no person who asked");
      const w = await tasks.grant(worker, input.type, rec.decision?.by);
      return { worker, type: input.type, status: w.status, ...(w.notice ? { notice: w.notice } : {}) };
    },

    async saveOwn(name, change, o) {
      // The door: an ACCEPTED proposal of this very step, for this name and
      // input, made by the customer whose type it is.
      const rec = typeof o?.proposal === "string" ? await deps.proposal(o.proposal) : null;
      const asked = rec ? { ...(isRecord(rec.input) ? rec.input : {}), ...(isRecord(rec.decision?.input) ? rec.decision.input : {}) } : {};
      const parsed = ownTypeInput.safeParse(asked);
      const customer = rec?.by.principal ?? rec?.by.actor;
      if (!rec || rec.step !== SET_OWN_TYPE_STEP || rec.status !== "accepted" || !parsed.success || !sameJson(parsed.data, { ...change, name }) || !customer) {
        throw new Error(`set_own_type_needs_yes: saving ${name} runs only as the apply of a task/set-own-type proposal its customer accepted`);
      }
      if (!(await isCustomer(customer))) {
        throw new Error(`not_a_customer: only a customer saves a task type of their own, and an admin opens a customer's account; the house's types are an admin's (task/set-type)`);
      }
      for (const k of ADMIN_TYPE_FIELDS) {
        if ((change as Record<string, unknown>)[k] != null) throw new Error(`admin_field: ${k} on a task type is an admin's to set`);
      }
      // A step grader or comparator runs on the server's say: an admin sets one.
      const grade = (change.tests as { grade?: unknown } | null | undefined)?.grade;
      const compare = (change.copies as { compare?: unknown } | null | undefined)?.compare;
      if ((grade !== undefined && grade !== "equal") || (compare !== undefined && compare !== "equal")) {
        throw new Error("admin_field: a customer's task type grades and compares answers by equal; a step grader is an admin's to set");
      }
      const existing = (await tasks.types()).find((t) => t.name === name);
      if (existing && existing.owner !== customer) throw new Error(`name_taken: there is a task type named ${name} already; pick another name`);
      const merged = mergeType(name, existing, { ...change, owner: customer });
      // An open task's pay was set aside at the pay it was made with; a
      // change past that would be the house's to pay.
      if (existing && (merged.paySats !== existing.paySats || merged.payPer !== existing.payPer || !sameJson(merged.copies ?? null, existing.copies ?? null))) {
        const open = typeof tasks.list === "function" ? (await tasks.list({ type: name, status: "open", limit: 1 })).length > 0 : true;
        if (open) throw new Error(`open_tasks: ${name} has tasks out at its pay now; its pay and copies change once they are answered, expired or cancelled`);
      }
      return tasks.setType(name, merged, customer, { holders: [customer] });
    },

    async account() {
      throw new Error("not_a_customer: a customer's own run reads their account (task/account)");
    },

    forPrincipal(principal) {
      const own = () => isCustomer(principal);
      const view: TaskTypesCapability = {
        ...door,
        async list() {
          const all = await door.list();
          return (await own()) ? all.filter((t) => t.owner === principal) : all;
        },
        async report(q = {}) {
          if (!(await own())) return door.report(q);
          const mine = new Set((await tasks.types()).filter((t) => t.owner === principal).map((t) => t.name));
          if (q.type !== undefined && !mine.has(q.type)) return [];
          return (await door.report(q)).filter((r) => mine.has(r.type));
        },
        async account(o) {
          if (!(await own()) || !deps.account) throw new Error("not_a_customer: only a customer has an account of their own here (an admin opens it)");
          return deps.account(principal, o);
        },
      };
      return Object.freeze(view);
    },
  };
  return door;
}

// ── the card ────────────────────────────────────────────────────────────────

/** The type as it would be saved, every field filled; what is wrong with a
 *  field the save would refuse (the merged rules), by field. */
interface Planned {
  title?: LocalText;
  intro?: LocalText;
  app: string;
  answer: unknown;
  leaseSeconds: number;
  withinHours: number;
  enabled: boolean;
  open: boolean;
  starter?: true;
  retake?: true;
  pick?: true;
  keep?: true;
  payPer?: "file";
  paySats: number;
  paySchedule?: PaySchedule;
  payUnit?: LocalText;
  holdHours: number;
  payOn?: "ok";
  limits?: LimitRule;
  tests?: TestRules;
  copies?: CopiesRule;
  attachments?: AttachmentRule;
  standing?: StandingRule;
  round?: RoundRule;
  onGroupSubmit?: OnGroupSubmitRule;
  check?: CheckRule;
  owner?: string;
}

/** Who pays a type's tasks, in the card's words (plans/task-owners.md). */
const ownerWords = (owner: string | undefined): string => (owner ? `${owner}'s account` : "this server's wallet");

/** A title as the card writes it: a map's texts joined, `Scan book / Escanear libro`. */
const titleText = (t: LocalText | undefined): string | undefined => (t === undefined ? undefined : typeof t === "string" ? t : Object.values(t).join(" / "));

const plannedOf = (t: TaskTypeRow): Planned => ({
  ...(t.title ? { title: t.title } : {}),
  ...(t.intro ? { intro: t.intro } : {}),
  app: t.app,
  answer: t.answer,
  leaseSeconds: t.leaseSeconds,
  withinHours: t.withinHours,
  enabled: t.enabled,
  open: t.open ?? true,
  ...(t.starter ? { starter: true as const } : {}),
  ...(t.retake ? { retake: true as const } : {}),
  ...(t.pick ? { pick: true as const } : {}),
  ...(t.keep ? { keep: true as const } : {}),
  ...(t.payPer === "file" ? { payPer: "file" as const } : {}),
  paySats: t.paySats ?? 0,
  ...(t.paySchedule ? { paySchedule: t.paySchedule } : {}),
  ...(t.payUnit ? { payUnit: t.payUnit } : {}),
  holdHours: t.holdHours,
  ...(t.payOn === "ok" ? { payOn: "ok" as const } : {}),
  ...(t.limits ? { limits: t.limits } : {}),
  ...(t.tests ? { tests: t.tests } : {}),
  ...(t.copies ? { copies: t.copies } : {}),
  ...(t.attachments ? { attachments: t.attachments } : {}),
  ...(t.standing ? { standing: t.standing } : {}),
  ...(t.round ? { round: t.round } : {}),
  ...(t.onGroupSubmit ? { onGroupSubmit: t.onGroupSubmit } : {}),
  ...(t.check ? { check: t.check } : {}),
  ...(t.owner ? { owner: t.owner } : {}),
});

interface Problems {
  tests?: string;
  copies?: string;
  attachments?: string;
  paySchedule?: string;
}

function plan(name: string, existing: TaskTypeRow | undefined, change: TypeFields): { planned: Planned; problems: Problems; openWarning?: string } {
  const problems: Problems = {};
  const merged = mergeType(name, existing, change);
  const rule = <T>(key: "tests" | "copies" | "attachments" | "paySchedule", check: () => T | undefined): T | undefined => {
    try {
      return check();
    } catch (err) {
      problems[key] = err instanceof Error ? err.message : String(err);
      return undefined;
    }
  };
  const tests = rule("tests", () => testRulesOf(merged.tests, shapeOnly));
  const copies = rule("copies", () => copiesRuleOf(merged.copies, shapeOnly));
  const attachments = rule("attachments", () => attachmentRuleOf(merged.attachments, merged.keep ? KEPT_FILES_MAX : MAX_ATTACHMENTS));
  const paySchedule = rule("paySchedule", () => normalizePaySchedule(merged.paySchedule, PAY_SATS_MAX));
  const pay = paySchedule ? 0 : merged.paySats && merged.paySats > 0 ? Math.round(merged.paySats * 1000) / 1000 : 0;
  const effectiveMaxPay = paySchedule ? payScheduleMaxSats(paySchedule) : pay;
  // Ruling 12: who a paid open type lets in is the admin's, so this is
  // said, never refused. A new type has no tests yet; a host's store that
  // counts none is not counted here.
  const ready = existing ? existing.readyTests : 0;
  const paid = { name, open: merged.open ?? true, paySats: effectiveMaxPay, ...(tests ? { tests } : {}) };
  const openWarning = problems.tests ? undefined : (openPayWarning(paid) ?? (ready === undefined ? undefined : openPayProblem(paid, ready)));
  return {
    ...(openWarning ? { openWarning } : {}),
    planned: {
      ...(merged.title ? { title: typeof merged.title === "string" ? merged.title.trim() : merged.title } : {}),
      ...(merged.intro ? { intro: typeof merged.intro === "string" ? merged.intro.trim() : merged.intro } : {}),
      app: merged.app,
      answer: merged.answer,
      leaseSeconds: merged.leaseSeconds ?? DEFAULT_LEASE_SECONDS,
      withinHours: merged.withinHours ?? DEFAULT_WITHIN_HOURS,
      enabled: merged.enabled ?? true,
      open: merged.open ?? true,
      ...(merged.starter ? { starter: true as const } : {}),
      ...(merged.retake ? { retake: true as const } : {}),
      ...(merged.pick ? { pick: true as const } : {}),
      ...(merged.keep ? { keep: true as const } : {}),
      ...(merged.payPer === "file" ? { payPer: "file" as const } : {}),
      paySats: pay,
      ...(paySchedule ? { paySchedule } : {}),
      ...(merged.payUnit ? { payUnit: typeof merged.payUnit === "string" ? merged.payUnit.trim() : merged.payUnit } : {}),
      holdHours: merged.holdHours ?? DEFAULT_HOLD_HOURS,
      ...(merged.payOn === "ok" ? { payOn: "ok" as const } : {}),
      ...(merged.limits && (merged.limits.budgetSats !== undefined || merged.limits.perWorkerDay !== undefined || merged.limits.adjustSats !== undefined) ? { limits: merged.limits } : {}),
      ...(tests ? { tests } : {}),
      ...(copies ? { copies } : {}),
      ...(attachments ? { attachments } : {}),
      ...(merged.standing ? { standing: merged.standing } : {}),
      ...(merged.round ? { round: merged.round } : {}),
      ...(merged.onGroupSubmit ? { onGroupSubmit: merged.onGroupSubmit } : {}),
      ...(merged.check ? { check: merged.check } : {}),
      ...(merged.owner ? { owner: merged.owner } : {}),
    },
    problems,
  };
}

const plural = (n: number, w: string) => `${n.toLocaleString("en-US", { maximumFractionDigits: 3 })} ${w}${n === 1 ? "" : "s"}`;
const roundMsat = (sats: number) => Math.round(sats * 1000) / 1000;
const satsText = (sats: number) => plural(roundMsat(sats), "sat");
const pct = (x: number) => `${Math.round(x * 1000) / 10}%`;
/** Dollars as the cards write them (`usdText`, src/remote.ts). */
const usdText = (n: number) => (n === 0 || Math.abs(n) >= 0.01 ? `$${n.toFixed(2)}` : `$${n.toPrecision(2)}`);

/** A lease's length in the unit it is a whole number of. */
export function secondsText(s: number): string {
  if (s % 3600 === 0) return plural(s / 3600, "hour");
  if (s % 60 === 0) return plural(s / 60, "minute");
  return plural(s, "second");
}

/** Why `schema` is not a flat form strut/views' TaskForm draws, or null:
 *  kit/src/folds/answer-form.ts's `formProblem`, which the engine's build
 *  cannot import (set-type.test.ts holds the two to the same verdict). */
export function formProblem(schema: unknown): string | null {
  if (!isRecord(schema) || schema["type"] !== "object") return "the answer is not an object of fields";
  const props = schema["properties"];
  if (!isRecord(props) || !Object.keys(props).length) return "the answer has no fields";
  for (const [name, raw] of Object.entries(props)) {
    if (!isRecord(raw)) return `${name} has no schema`;
    const type = raw["type"];
    const items = isRecord(raw["items"]) ? raw["items"] : undefined;
    if (type === "string" || type === "number" || type === "integer" || type === "boolean") continue;
    if (type === "array" && ((Array.isArray(items?.["enum"]) && items["enum"].length) || (Array.isArray(items?.["anyOf"]) && items["anyOf"].length))) continue;
    if (type === "array") return `${name} is a list of values a form cannot pick from (no enum)`;
    return `${name} is ${type === "object" ? "a nested object" : `of type ${String(type)}`}`;
  }
  return null;
}

const between = (lo: unknown, hi: unknown, what: (lo: string, hi: string) => [string, string, string]): string => {
  const [both, low, high] = what(String(lo), String(hi));
  if (typeof lo === "number" && typeof hi === "number") return both;
  if (typeof lo === "number") return low;
  if (typeof hi === "number") return high;
  return "";
};

/** One field of a flat form, as the card writes it: `same: yes or no, required`. */
function fieldLine(key: string, p: Record<string, unknown>, required: boolean): string {
  const title = typeof p["title"] === "string" && p["title"] ? ` ("${p["title"]}")` : "";
  let kind: string;
  if (Array.isArray(p["enum"])) kind = `one of ${p["enum"].map(String).join(", ")}`;
  else if (p["type"] === "boolean") kind = "yes or no";
  else if (p["type"] === "string") kind = `text${between(p["minLength"], p["maxLength"], (a, b) => [` of ${a} to ${b} characters`, ` of at least ${a} characters`, ` up to ${b} characters`])}`;
  else if (p["type"] === "number" || p["type"] === "integer") {
    kind = `${p["type"] === "integer" ? "a whole number" : "a number"}${between(p["minimum"], p["maximum"], (a, b) => [` from ${a} to ${b}`, ` of at least ${a}`, ` of at most ${b}`])}`;
  } else {
    const items = isRecord(p["items"]) ? p["items"] : {};
    const options = Array.isArray(items["enum"]) ? items["enum"].map(String) : Array.isArray(items["anyOf"]) ? items["anyOf"].map((o) => String(isRecord(o) ? (o["title"] ?? o["const"]) : o)) : [];
    kind = `any of ${options.join(", ")}${between(p["minItems"], p["maxItems"], (a, b) => [` (${a} to ${b} of them)`, ` (at least ${a})`, ` (at most ${b})`])}`;
  }
  return `${key}${title}: ${kind}${required ? ", required" : ""}`;
}

/** The answer as the card says it: one line per field, or what the app must
 *  draw itself, with the schema. */
export function answerText(schema: unknown): string {
  if (sameJson(schema, EMPTY_ANSWER)) return "no fields: only the files sent with it";
  const problem = formProblem(schema);
  if (problem) return `needs the app's own view (${problem}):\n${JSON.stringify(schema)}`;
  const s = schema as { properties: Record<string, Record<string, unknown>>; required?: unknown };
  const required = new Set(Array.isArray(s.required) ? s.required : []);
  return Object.entries(s.properties)
    .map(([k, p]) => fieldLine(k, p, required.has(k)))
    .join("\n");
}

const gradeText = (g: GradeRule) => (g === "equal" ? "equal answers" : `the step ${g.step}`);

export function testsText(r: TestRules | undefined): string {
  if (!r) return "off";
  return (
    `on: ${pct(r.rate)} of tasks are tests (${pct(r.newRate)} until a worker has answered ${r.newTasks} real ones); ` +
    `${r.practice ? `${plural(r.practice, "practice test")} before qualifying; ` : ""}` +
    `${r.qualify ? `${plural(r.qualify, "test")} to qualify before any real task` : "no qualifying"}; ` +
    `a grant is revoked under ${pct(r.threshold)} passed of the last ${r.window} graded, read once ${r.minGraded} are; ` +
    `graded by ${gradeText(r.grade)}${r.grade === "equal" ? "" : `, at most ${usdText(r.gradeCapUsd)} a grading`}`
  );
}

export function copiesText(c: CopiesRule | undefined): string {
  if (!c) return "off: a step asks one worker";
  return (
    `on: a step may ask up to ${plural(c.max, "worker")}, each paid; ${c.agree} matching answers settle a task, compared by ${gradeText(c.compare)}; ` +
    `when they disagree ${c.onDisagree === "more" ? `one more worker is asked, up to ${c.max}` : "the task is disputed"}`
  );
}

const ruleValue = (v: unknown) => (typeof v === "object" && v !== null ? JSON.stringify(v) : String(v));

/** A rules object's change, key by key: `tests: rate 0.05 → 0.1`. */
function rulesDiff(label: string, before: object | undefined, after: object | undefined): string | undefined {
  if (!before && !after) return undefined;
  if (!before) return `${label}: off → on`;
  if (!after) return `${label}: on → off`;
  const b = before as Record<string, unknown>;
  const a = after as Record<string, unknown>;
  const keys = Object.keys(a).filter((k) => !sameJson(b[k], a[k]));
  return keys.length ? `${label}: ${keys.map((k) => `${k} ${ruleValue(b[k])} → ${ruleValue(a[k])}`).join(", ")}` : undefined;
}

/** What the save would refuse, first by field: the card's "Approving it fails". */
const failureOf = (problems: Problems): string | undefined => problems.paySchedule ?? problems.tests ?? problems.copies ?? problems.attachments;

/** 3-part pay schedule in the card's words, with sats and USD breakdown. */
function payScheduleText(ps: PaySchedule, money: (sats: number) => string): string {
  const parts: string[] = [];
  if (ps.startSats > 0) parts.push(`${money(ps.startSats)} start (after ${ps.minInspectSec}s active)`);
  if (ps.perMinuteSats > 0 && ps.maxMinutes > 0) {
    parts.push(`${money(ps.perMinuteSats)}/min active (capped at ${plural(ps.maxMinutes, "minute")}, max ${money(ps.perMinuteSats * ps.maxMinutes)})`);
  }
  if (ps.bonusSats > 0) parts.push(`${money(ps.bonusSats)} bonus on OK`);
  const max = payScheduleMaxSats(ps);
  return `${parts.join(" + ")} — up to ${money(max)} per lease`;
}

/** A type's limits in words: "stops at $60.00 (60,000 sats) paid in all;
 *  at most 540 a worker a day"; "none". */
function limitsText(l: LimitRule | undefined, money: (sats: number) => string): string {
  const parts: string[] = [];
  if (l?.budgetSats !== undefined) parts.push(`stops at ${money(l.budgetSats)} paid in all`);
  if (l?.perWorkerDay !== undefined) parts.push(`at most ${l.perWorkerDay.toLocaleString("en-US")} a worker a day`);
  if (l?.adjustSats !== undefined) parts.push(`the workflow may pay a worker up to ${money(l.adjustSats)} more a task`);
  return parts.join("; ") || "none";
}

/** A hold in days when it is a whole number of them; "none" for 0. */
const payOnWords = (payOn: "ok" | "answer" | undefined | null) => (payOn === "ok" ? "once marked OK" : "as handed in");
const holdText = (hours: number) => (hours === 0 ? "none" : hours % 24 === 0 ? plural(hours / 24, "day") : plural(hours, "hour"));

/** "4 photos", "1 to 3 photos", "up to 2 files": what an answer carries, in
 *  the person's words; "" for none. */
function filesWords(a: AttachmentRule | undefined): string {
  if (!a || a.max === 0) return "";
  const photos = a.types.every((t) => t.startsWith("image/"));
  const noun = (n: number) => (photos ? (n === 1 ? "photo" : "photos") : n === 1 ? "file" : "files");
  if (a.min === a.max) return `${a.max} ${noun(a.max)}`;
  if (a.min === 0) return `up to ${a.max} ${noun(a.max)}`;
  return `${a.min} to ${a.max} ${noun(a.max)}`;
}

/** One question of the answer, as a worker reads it: its title (else its
 *  key) and what they give. */
function questionLine(key: string, p: Record<string, unknown>, required: boolean): string {
  const title = typeof p["title"] === "string" && p["title"] ? p["title"] : `${key[0]!.toUpperCase()}${key.slice(1)}`;
  let kind: string;
  if (Array.isArray(p["enum"])) {
    const opts = p["enum"].map(String);
    kind = opts.length > 1 ? `${opts.slice(0, -1).join(", ")} or ${opts.at(-1)}` : opts.join("");
  } else if (p["type"] === "boolean") kind = "yes or no";
  else if (p["type"] === "number" || p["type"] === "integer") kind = typeof p["minimum"] === "number" && typeof p["maximum"] === "number" ? `${p["minimum"]} to ${p["maximum"]}` : "a number";
  else if (p["type"] === "array") kind = "a few picks from a list";
  else kind = "a few words";
  return `• ${title} — ${kind}${required ? "" : " (optional)"}`;
}

/** What a worker hands in: the files, then the questions they answer. */
function handInText(answer: unknown, a: AttachmentRule | undefined): string {
  const files = filesWords(a);
  if (answer === undefined || sameJson(answer, EMPTY_ANSWER)) return files || "nothing";
  if (formProblem(answer)) return `${files ? `${files}, and ` : ""}an answer the worker app draws itself (see The answer under Details)`;
  const s = answer as { properties: Record<string, Record<string, unknown>>; required?: unknown };
  const required = new Set(Array.isArray(s.required) ? s.required : []);
  const questions = Object.entries(s.properties).map(([k, p]) => questionLine(k, p, required.has(k)));
  return `${files ? `${files}, and answers` : "Answers"}:\n${questions.join("\n")}`;
}

/** A type's check (§5.6.7 c) in the person's words; "" for none. */
function checkWords(c: CheckRule | undefined): string {
  if (!c) return "";
  const rubric = c.config?.["rubric"];
  if (c.step === "grade/judge") return typeof rubric === "string" && rubric.trim() ? `a model checks it: “${rubric.trim()}”` : "a model checks it does what the task asks";
  return `checked by ${c.step}`;
}

/** A change's line, in the card's plain labels. */
const changeLabel: Record<string, string> = {
  title: "what workers call it",
  "drawn by": "worker app",
  answer: "questions",
  lease: "time to finish",
  "expires after": "expiry",
  "turned on": "turned on",
  "turned off": "turned off",
  "who takes it": "who can do it",
  pay: "pay",
  hold: "wait before withdrawing",
  tests: "tests",
  copies: "copies",
  files: "photos",
  when: "when",
  onGroupSubmit: "on group submit",
  check: "checked when handed in",
};

/**
 * The card (§9.8), for a person who is not technical: a sentence, then what
 * a worker hands in, when, who can do it and the pay, in their words; the
 * type's own settings under Details (`detail`). For a change, what changes.
 * The app's problem, a rise in pay, a paid type anyone may take and what the
 * save would refuse are dangers, never folded. `existing` is the type as
 * `list()` reads it; `appProblem` and `usdPerBtc` the door's reads.
 */
export function typeCard(cfg: TypeChange, o: { existing?: TaskTypeRow; appProblem?: string; usdPerBtc?: number } = {}): ProposalDescription {
  const { name, ...change } = cfg;
  const { existing, appProblem, usdPerBtc } = o;
  const { planned: after, problems, openWarning } = plan(name, existing, change);
  const before = existing ? plannedOf(existing) : undefined;
  const turnsOff = !!before?.enabled && !after.enabled;
  const human = titleText(after.title) ?? name.replace(/[-_]+/g, " ");
  const title = !existing ? `New task: ${human}` : turnsOff ? `Turn off task: ${human}` : `Change task: ${human}`;
  /** "$3.50 (5,500 sats)", or the sats alone with no rate. */
  const money = (sats: number) => (!sats ? "unpaid" : usdPerBtc ? `${usdText((roundMsat(sats) * usdPerBtc) / 1e8)} (${satsText(sats)})` : satsText(sats));
  const whoWords = (open: boolean) => (open ? "anyone signed in to the worker page" : "only people you invite");
  const whenWords = (p: Pick<Planned, "standing" | "round">) => (p.standing ? "any time" : p.round ? "one for each item, when you send a round" : "when a workflow sends one");

  // What changes, field by field, in the card's words.
  const changes: string[] = [];
  if (before) {
    const line = (key: string, was: string, now: string) => changes.push(`${changeLabel[key] ?? key}: ${was} → ${now}`);
    if (!sameJson(before.title ?? "", after.title ?? "")) line("title", before.title ? `“${titleText(before.title)}”` : "none", after.title ? `“${titleText(after.title)}”` : "none");
    if (!sameJson(before.intro ?? "", after.intro ?? "")) line("intro", before.intro ? "set" : "none", after.intro ? "set" : "none");
    if (before.app !== after.app) line("drawn by", before.app, after.app);
    if (after.answer !== undefined && !sameJson(before.answer, after.answer)) changes.push("questions: new ones (see A worker hands in)");
    if (before.leaseSeconds !== after.leaseSeconds) line("lease", secondsText(before.leaseSeconds), secondsText(after.leaseSeconds));
    if (before.withinHours !== after.withinHours) line("expires after", plural(before.withinHours, "hour"), plural(after.withinHours, "hour"));
    if (before.enabled !== after.enabled) changes.push(after.enabled ? "turned on" : "turned off");
    if (before.open !== after.open) line("who takes it", whoWords(before.open), whoWords(after.open));
    if (!!before.starter !== !!after.starter) changes.push(after.starter ? "given with every invite" : "no longer given with every invite");
    if (!!before.retake !== !!after.retake) changes.push(after.retake ? "a worker may take a task again after passing on it" : "a task a worker passed on is no longer theirs again");
    if (!!before.pick !== !!after.pick) changes.push(after.pick ? "workers see its open tasks and pick one" : "workers are handed the next task, with no list to pick from");
    if (!!before.keep !== !!after.keep) changes.push(after.keep ? "a worker keeps its task open and saves to it as they go" : "a task is answered in one go, inside its time");
    if ((before.payPer ?? "answer") !== (after.payPer ?? "answer")) changes.push(after.payPer === "file" ? "pay is for each file of an answer" : "pay is for the whole answer");
    if (before.paySats !== after.paySats) line("pay", money(before.paySats), money(after.paySats));
    if (!problems.paySchedule && !sameJson(before.paySchedule ?? null, after.paySchedule ?? null)) {
      line(
        "pay schedule",
        before.paySchedule ? payScheduleText(before.paySchedule, money) : "none",
        after.paySchedule ? payScheduleText(after.paySchedule, money) : "none",
      );
    }
    if (!sameJson(before.payUnit ?? "", after.payUnit ?? "")) line("pay unit", before.payUnit ? `per ${titleText(before.payUnit)}` : "per answer", after.payUnit ? `per ${titleText(after.payUnit)}` : "per answer");
    if (before.holdHours !== after.holdHours) line("hold", holdText(before.holdHours), holdText(after.holdHours));
    if ((before.payOn ?? "answer") !== (after.payOn ?? "answer")) line("paid", payOnWords(before.payOn), payOnWords(after.payOn));
    if (!sameJson(before.limits ?? null, after.limits ?? null)) line("limits", limitsText(before.limits, money), limitsText(after.limits, money));
    if (!problems.tests) {
      const d = rulesDiff("tests", before.tests, after.tests);
      if (d) changes.push(d);
    }
    if (!problems.copies) {
      const d = rulesDiff("copies", before.copies, after.copies);
      if (d) changes.push(d);
    }
    if (!problems.attachments && !sameJson(before.attachments, after.attachments)) line("files", filesWords(before.attachments) || "none", filesWords(after.attachments) || "none");
    if (before.standing?.workflow !== after.standing?.workflow || before.round?.workflow !== after.round?.workflow) line("when", whenWords(before), whenWords(after));
    if (before.onGroupSubmit?.workflow !== after.onGroupSubmit?.workflow) line("onGroupSubmit", before.onGroupSubmit?.workflow ?? "none", after.onGroupSubmit?.workflow ?? "none");
    if (!sameJson(before.check ?? null, after.check ?? null)) line("check", checkWords(before.check) || "not checked", checkWords(after.check) || "not checked");
    if (before.owner !== after.owner) line("paid by", ownerWords(before.owner), ownerWords(after.owner));
  }
  const shapeChanged = !!before && after.answer !== undefined && !sameJson(before.answer, after.answer);
  const effectivePay = (p: Pick<Planned, "paySats" | "paySchedule"> | undefined) => (p?.paySchedule ? payScheduleMaxSats(p.paySchedule) : (p?.paySats ?? 0));
  const payBefore = effectivePay(before);
  const payAfter = effectivePay(after);
  const rises = payAfter > payBefore;

  // Shown: what the person decides on, in their words.
  const fields: CardField[] = [];
  if (before) fields.push({ label: "What changes", value: changes.length ? changes.join("\n") : "nothing: it is already so" });
  fields.push(
    problems.attachments
      ? { label: "A worker hands in", value: `refused: ${problems.attachments}`, danger: true }
      : { label: "A worker hands in", value: handInText(after.answer, after.attachments) },
  );
  fields.push({
    label: "When",
    value: after.standing
      ? after.keep
        ? `Any time: a worker starts one whenever they like, keeps it open with no time limit and adds to it as they go, any number at once. Handing one in starts the workflow ${after.standing.workflow}.`
        : `Any time: a worker starts one whenever they like, and many can work at once. Each one they hand in starts the workflow ${after.standing.workflow}.`
      : after.round
        ? `One for each item, when you send a round: from Workers (Send a round), or by asking here. The workflow ${after.round.workflow} makes them.`
        : "When a workflow sends one out: one for each thing it asks about.",
  });
  if (after.onGroupSubmit) {
    fields.push({ label: "On group submit", value: `Runs the workflow ${after.onGroupSubmit.workflow} when a group is submitted.` });
  }
  if (after.owner) {
    fields.push({ label: "Paid by", value: `${ownerWords(after.owner)}: each task's pay is set aside from it when the task is sent out, and a task it cannot cover is not sent.` });
  }
  // §5.6.7 c: what an answer must pass before it is accepted, and so paid,
  // in the person's words: shown when there is a check or pay, else under
  // Details.
  const checked: CardField = {
    label: "Checked when handed in",
    value: after.check
      ? `Yes: ${checkWords(after.check)}. One that fails is refused with the reason: the worker keeps the task and sends it again, and nothing is paid for it.${after.check.step === "grade/judge" ? " Each answer costs one model call." : ""}`
      : `No: every answer that fits is accepted${payAfter && after.payOn !== "ok" && !after.paySchedule ? ", and paid," : ""} the moment it is handed in.`,
  };
  if (after.check || payAfter) fields.push(checked);
  // A paid type anyone may take (ruling 12), in the person's words: no
  // qualifying test, or too few of its test tasks ready.
  const qualify = after.tests?.qualify ?? 0;
  const ready = existing?.readyTests ?? 0;
  const warn = !openWarning
    ? undefined
    : qualify
      ? { who: `but only ${ready} of its ${plural(qualify, "test task")} are ready, so nobody new can start until ${qualify - ready} more are made`, summary: `Nobody new can start it until ${qualify - ready} more test tasks are made.` }
      : { who: "and they are paid from their first one: there is no qualifying test, so only your own review of their answers checks them", summary: "Anyone signed in is paid from their first one, with no qualifying test." };
  const who = after.starter
    ? "Everyone you invite, to any work: it comes with every invite, as the first run a new worker does before the work they were invited to."
    : after.open
      ? `Anyone signed in to the worker page${qualify ? `, after passing a test of ${plural(qualify, "task")}` : ""}${warn ? `, ${warn.who}` : ""}.`
      : "Only people you invite: give it to each of them in Workers.";
  fields.push({ label: "Who can do it", value: who, ...(warn ? { danger: true } : {}) });
  const byFile = after.payPer === "file";
  const perUnit = after.payUnit ? `per ${titleText(after.payUnit)}` : byFile ? "for each file handed in" : "for each one";
  let pay: string;
  if (problems.paySchedule) {
    pay = `refused: ${problems.paySchedule}`;
  } else if (after.paySchedule) {
    pay = `${payScheduleText(after.paySchedule, money)}, from this server's wallet. Workers can withdraw settled earnings ${after.holdHours ? `${holdText(after.holdHours)} later` : "at once"}.`;
    if (before && !sameJson(before.paySchedule ?? null, after.paySchedule) && payBefore > 0) {
      pay += ` Previously up to ${money(payBefore)}.`;
    }
  } else if (after.paySats) {
    pay =
      after.payOn === "ok"
        ? `${money(after.paySats)} ${perUnit} marked OK — by you, or by the workflow itself — from this server's wallet; one marked rejected is never paid. Workers can withdraw it ${after.holdHours ? `${holdText(after.holdHours)} after the OK` : "once it is OK'd"}.`
        : `${money(after.paySats)} ${perUnit}, from this server's wallet. Workers can withdraw it ${after.holdHours ? `${holdText(after.holdHours)} later` : "at once"}.`;
    if (before && payBefore !== after.paySats) pay += ` It is ${money(payBefore)} now.`;
  } else {
    pay = "Unpaid.";
    if (before && payBefore !== 0) pay += ` It is ${money(payBefore)} now.`;
  }
  const week = existing?.answeredWeek;
  // Paid by the file, an answer's cost is its files': the week's answers say nothing of it.
  if (existing && week !== undefined && payAfter && !byFile && !problems.paySchedule) {
    pay += !week
      ? " None were done in the last week."
      : ` The last week's ${plural(week, "answer")} would have cost ${after.paySchedule ? "up to " : ""}${money(week * payAfter)}` + (payBefore !== payAfter ? `, against ${money(week * payBefore)} at the pay now.` : ".");
  }
  fields.push({ label: "Pay", value: pay, ...(rises || problems.paySchedule ? { danger: true } : {}) });
  if (after.limits) fields.push({ label: "Limits", value: limitsText(after.limits, money) });

  // Under Details: the type's own settings, for whoever wants them.
  const named = after.title ? `${name} (“${titleText(after.title)}”)` : name;
  fields.push({ label: "Task type", value: appProblem ? `${named}, in the app ${after.app} — ${appProblem}` : `${named}, in the app ${after.app}`, ...(appProblem ? { danger: true } : { detail: true }) });
  fields.push({ label: "The answer", value: answerText(after.answer), detail: true });
  fields.push({
    label: "Time limits",
    value: after.keep
      ? "None: a worker keeps one open as long as they like."
      : `${secondsText(after.leaseSeconds)} to finish one once started${after.standing ? "" : `; one nobody takes expires after ${plural(after.withinHours, "hour")}`}`,
    detail: true,
  });
  const workers = existing?.workers;
  fields.push({
    label: "Workers",
    value: !existing
      ? after.starter
        ? "none yet: everyone you invite from now on holds it"
        : after.open
          ? "none yet: anyone signed in holds it from their first ask"
          : "none yet: you give it to each worker in the Workers app"
      : workers === undefined
        ? "not counted on this server"
        : `${workers} hold it`,
    detail: true,
  });
  if (before) {
    const open = existing?.openTasks;
    fields.push({
      label: "Open tasks",
      value:
        open === undefined
          ? "not counted on this server"
          : turnsOff && open
            ? `${open}: not handed out once it is off; they expire when due`
            : shapeChanged && open
              ? `${open}: their answers are checked against the new questions when handed in`
              : String(open),
      detail: true,
    });
  }
  fields.push(problems.tests ? { label: "Tests", value: `refused: ${problems.tests}`, danger: true } : { label: "Tests", value: testsText(after.tests), detail: true });
  fields.push(problems.copies ? { label: "Copies", value: `refused: ${problems.copies}`, danger: true } : { label: "Copies", value: copiesText(after.copies), detail: true });
  if (!after.check && !payAfter) fields.push({ ...checked, detail: true });

  const lines: string[] = [];
  if (!existing) {
    const whoShort = after.starter ? "Everyone you invite, whatever the invite is for," : after.open ? "Anyone signed in to the worker page" : "Only people you invite";
    const whenShort = after.standing ? " whenever they like, as many as they like," : " when a workflow sends one out,";
    const unitShort = after.payUnit ? `per ${titleText(after.payUnit)}` : "each";
    lines.push(
      `${whoShort} can do the "${human}" task${whenShort} ${
        after.paySchedule
          ? `for ${payScheduleText(after.paySchedule, money)}, paid from this server's wallet`
          : after.paySats
            ? `for ${money(after.paySats)} ${unitShort}, paid from this server's wallet`
            : "unpaid"
      }.`,
    );
    if (!after.enabled) lines.push("It starts switched off: nobody gets one until it is turned on.");
  } else if (turnsOff) {
    lines.push(`Turns off the "${human}" task: nobody gets a new one, and the open ones expire when due.`);
  } else {
    lines.push(changes.length ? `Changes the "${human}" task: ${changes.map((c) => c.split(":")[0]).join(", ")}.` : `Changes nothing in the "${human}" task: it is already so.`);
  }
  if (appProblem) lines.push(`Workers cannot do it yet: ${appProblem}.`);
  if (rises && existing) lines.push(`Its pay goes up from ${money(payBefore)} to ${after.paySchedule ? `up to ${money(payAfter)}` : money(payAfter)} each.`);
  if (warn) lines.push(warn.summary);
  const fails = failureOf(problems);
  if (fails) lines.push(`Approving it fails: ${fails}.`);
  return { title, summary: lines.join(" "), fields, actions: { accept: "Approve", reject: "Don't" }, full: true };
}

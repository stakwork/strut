/**
 * The task side on the task store's file (`task-store.ts`'s semantics; its
 * memory twin passes the same suite, tasks.test.ts): `task_types`, `tasks`
 * and `leases`. `take` is ONE guarded statement (rule 2), `settle` two
 * guarded updates in one transaction committed with `synchronous=full`.
 *
 * Pay (plans/human-steps.md §8.1) added four nullable columns —
 * `task_types.pay_msat`, `task_types.hold_hours`, `leases.pay_msat`,
 * `leases.booked_at` — each added with `ALTER TABLE … ADD COLUMN` when the
 * file lacks it, `user_version` still 1: a file from before opens as it is,
 * and a strut from before reads past them and writes them null.
 *
 * Schema version 2 (plans/human-steps.md §7.7, item 4) is whole here,
 * copies' columns too (item 4b uses them): `task_types.tests` and
 * `.copies` (JSON, null is off), the `tests` table, `tasks.test`,
 * `.served_to` (unique with `test`), `.copies`, `.grade`, `.graded_at`,
 * `.grade_note`, and `leases.answer`. The status CHECK gains `disputed` and
 * the root CHECK `test`; SQLite cannot change a CHECK, so a version 1
 * `tasks` table is rebuilt (made anew, copied, renamed), its `seq` kept.
 * `taskSchema` does it, inside the file's one migration transaction
 * (`TaskDb.migrate`).
 *
 * Copies (plans/human-steps.md §7.6, item 4b) use version 2's columns and
 * add one, `leases.agrees` (whether a copy's answer agreed, once its task
 * was decided), the way pay's were added: `ADD COLUMN` when the file lacks
 * it, `user_version` still 2. *
 * Open types (plans/human-steps.md ruling 9) add `task_types.invite_only`
 * the same way: null or 0 is open, so a type on file from before is open.
 * Files from a worker (§5.6, item 8) add `task_types.attachments` (the
 * type's rule, JSON, null takes none) and `leases.attachments` (what an
 * answer saved, JSON) the same way. Standing types (§5.7, item 9) add
 * `task_types.standing` (the rule, JSON, null: not standing),
 * `tasks.standing` (1 on a standing type's task) and `tasks.launched_at`
 * (when its run was launched) the same way, and a run's reply to its
 * workers `tasks.reply` (JSON: `{ show?, files?, at }`, null: none).
 * The group a run names with its reply adds `tasks.group_key` the same way
 * (null: none), with the partial index `tasks_group`.
 * A type's title, what workers call it (plans/i18n.md), adds
 * `task_types.title` the same way (null: none).
 * A group's status adds the table `task_group_status`, one row a change
 * (`create table if not exists`): a file from before has none, so every
 * group in it is open.
 * Kept tasks (docs/tasks.md "Kept tasks") add `task_types.keep` and
 * `.pay_per`, and `leases.kept` (1 on a kept lease) and `.from_lease` (the
 * handed-in lease it was started from), the same way; a kept lease still
 * open keeps what was saved so far in `leases.answer` and `.attachments`.
 * A rejection's marks on the answer's files add `reviews.marks` (JSON, null:
 * none) the same way.
 */
import type { StatementSync } from "node:sqlite";
import { opt, type Row, type TaskDb } from "./db.js";
import type { AnswerSchema } from "./answer-schema.js";
import type { AttachmentRule } from "./answer-files.js";
import type { RunAttachment } from "../core.js";
import {
  DEFAULT_HOLD_HOURS,
  DEFAULT_TEST_RULES,
  DUE_SOON_MS,
  KEPT_UNTIL,
  keptFiles,
  fixFiles,
  type KeepResult,
  GRADE_NOTE_MAX,
  STATS_SAMPLE,
  STATS_WINDOWS,
  type QueueCounts,
  type StatsWindow,
  type WindowCounts,
  type WorkerWeek,
  pageLimit,
  payMsatOf,
  pickIn,
  type CopiesDecision,
  type CopiesRule,
  type GradeResult,
  type GradeRule,
  type Lease,
  type LeaseStatus,
  type NewTask,
  type SettleResult,
  type RoundRule,
  type OnGroupSubmitRule,
  type CheckRule,
  type StandingRule,
  type LimitRule,
  type LeaseTotals,
  type GroupStatus,
  type GroupStatusRecord,
  type TaskGroup,
  type TaskGroupQuery,
  type TaskListQuery,
  type TaskRecord,
  type TaskReply,
  type TaskSettled,
  type TaskStatus,
  type TaskStore,
  type TaskType,
  type NewTest,
  type ReviewMark,
  type ReviewRecord,
  type SkillCompletedVia,
  type SkillRecord,
  type SkillTutorial,
  type StandingQuery,
  type StandingRow,
  type TaskTypeSkillLink,
  type TestChange,
  type TestCounts,
  type TestInstance,
  type TestKind,
  type TestRecord,
  type TestRules,
  type WorkerSkillProgress,
} from "./task-store.js";
import type { LocalText } from "./tasks.js";

/** The `tasks` table as version 2 has it: a new file's, and what a version 1
 *  table is rebuilt into. */
const TASKS_TABLE = (name: string) => `
create table if not exists ${name} (
  seq integer primary key autoincrement,
  id text not null unique,
  type text not null,
  workflow text not null,
  run_id text not null,
  path text not null,
  show text not null,
  files text not null,
  root text not null check (root in ('run', 'job', 'test')),
  job text,
  status text not null check (status in ('open', 'settled', 'expired', 'cancelled', 'disputed')),
  created integer not null,
  due integer not null,
  settled_at integer,
  answer text,
  by text,
  test text,
  served_to text,
  copies integer not null default 1,
  grade text check (grade in ('pass', 'fail', 'error')),
  graded_at integer,
  grade_note text,
  standing integer,
  launched_at integer,
  reply text,
  group_key text,
  payer text,
  unique (workflow, run_id, path)
) strict;`;

/** Version 1's columns of `tasks`: what a rebuild copies. */
const TASKS_V1_COLUMNS = "seq, id, type, workflow, run_id, path, show, files, root, job, status, created, due, settled_at, answer, by";

/** The `task_group_status` table with 3-state status (`open | submitted | done`)
 *  and `launched_at` for crash-safe `onGroupSubmit` dispatch. */
const TASK_GROUP_STATUS_TABLE = (name: string) => `
create table if not exists ${name} (
  type text not null,
  group_key text not null,
  status text not null check (status in ('open', 'submitted', 'done')),
  why text,
  by text,
  at integer not null,
  launched_at integer
) strict;`;

const TASK_GROUP_STATUS_V1_COLUMNS = "type, group_key, status, why, by, at";

const SCHEMA = `
create table if not exists task_types (
  name text primary key,
  app text not null,
  answer text not null,
  lease_seconds integer not null,
  within_hours real not null,
  enabled integer not null,
  changed_at integer not null,
  changed_by text,
  pay_msat integer,
  pay_unit text,
  hold_hours real,
  tests text,
  copies text,
  invite_only integer,
  attachments text,
  standing text,
  round_rule text,
  on_group_submit text,
  title text,
  intro text,
  limits text,
  check_rule text,
  pay_on text,
  starter integer,
  retake integer,
  pick integer,
  owner text,
  keep integer,
  pay_per text
) strict;
${TASKS_TABLE("tasks")}

create table if not exists leases (
  id text primary key,
  task text not null,
  worker text not null,
  type text not null,
  taken integer not null,
  expires integer not null,
  status text not null check (status in ('open', 'submitted', 'expired', 'skipped')),
  closed integer,
  reason text,
  pay_msat integer,
  booked_at integer,
  answer text,
  agrees integer,
  attachments text,
  kept integer,
  from_lease text,
  unique (task, worker)
) strict;

create table if not exists tests (
  id text primary key,
  type text not null,
  kind text not null default 'check' check (kind in ('check', 'practice')),
  show text not null,
  files text not null,
  expected text not null,
  explain text,
  grade text,
  from_task text,
  from_worker text,
  ready integer not null,
  created integer not null,
  created_by text,
  retired integer,
  retired_by text,
  served integer not null default 0
) strict;

create table if not exists reviews (
  task text not null,
  worker text not null,
  verdict text not null check (verdict in ('ok', 'rejected')),
  why text,
  marks text,
  by text,
  at integer not null,
  primary key (task, worker)
) strict, without rowid;

${TASK_GROUP_STATUS_TABLE("task_group_status")}

create table if not exists skills (
  slug text primary key,
  owner text,
  title text not null,
  description text,
  tutorial text,
  tutorial_version integer not null default 0,
  required_version integer not null default 0,
  enabled integer not null default 1,
  changed_at integer not null,
  changed_by text
) strict;

create table if not exists task_type_skills (
  task_type text not null,
  skill text not null,
  sort_order integer not null default 0,
  changed_at integer not null,
  changed_by text,
  primary key (task_type, skill)
) strict, without rowid;

create table if not exists worker_skill_progress (
  actor text not null,
  skill text not null,
  tutorial_version integer not null,
  completed_at integer not null,
  completed_via text not null check (completed_via in ('viewed', 'practice', 'staff')),
  primary key (actor, skill)
) strict, without rowid;
`;

/** Columns added to a table that has the rest: pay's (§8.1, #664, version 1
 *  still) and version 2's on the tables it does not rebuild. */
const ADDED: Array<[table: string, column: string, type: string]> = [
  ["task_types", "pay_msat", "integer"],
  ["task_types", "hold_hours", "real"],
  ["task_types", "tests", "text"],
  ["task_types", "copies", "text"],
  ["task_types", "invite_only", "integer"],
  ["leases", "pay_msat", "integer"],
  ["leases", "booked_at", "integer"],
  ["leases", "answer", "text"],
  ["leases", "agrees", "integer"],
  ["task_types", "attachments", "text"],
  ["leases", "attachments", "text"],
  ["task_types", "standing", "text"],
  ["tasks", "standing", "integer"],
  ["tasks", "launched_at", "integer"],
  ["task_types", "round_rule", "text"],
  ["task_types", "on_group_submit", "text"],
  ["tasks", "reply", "text"],
  ["tasks", "group_key", "text"],
  ["task_types", "title", "text"],
  ["task_types", "limits", "text"],
  ["task_types", "check_rule", "text"],
  ["task_types", "pay_on", "text"],
  ["task_group_status", "launched_at", "integer"],
  ["task_types", "intro", "text"],
  ["tests", "kind", "text not null default 'check'"],
  ["tests", "explain", "text"],
  ["task_types", "starter", "integer"],
  ["task_types", "retake", "integer"],
  ["task_types", "pick", "integer"],
  ["task_types", "pay_unit", "text"],
  ["task_types", "owner", "text"],
  ["tasks", "payer", "text"],
  ["task_types", "keep", "integer"],
  ["task_types", "pay_per", "text"],
  ["leases", "kept", "integer"],
  ["leases", "from_lease", "text"],
  ["reviews", "marks", "text"],
];

/** Every index, made once its table and columns are there (a rebuilt
 *  `tasks` lost its own). */
const INDEXES = `
create index if not exists tasks_open on tasks(type, seq) where status = 'open';
create index if not exists tasks_due on tasks(due) where status = 'open';
create index if not exists tasks_type on tasks(type, seq);
create index if not exists tasks_status on tasks(status, seq);
create index if not exists tasks_open_tests on tasks(seq) where status = 'open' and test is not null;
create index if not exists tasks_tested on tasks(served_to, type, settled_at) where test is not null;
create index if not exists tasks_test on tasks(test, served_to) where test is not null;
create index if not exists tasks_ungraded on tasks(settled_at) where test is not null and status = 'settled' and grade is null;
create index if not exists tasks_open_copies on tasks(seq) where status = 'open' and copies > 1;
create index if not exists leases_open_task on leases(task) where status = 'open';
create index if not exists leases_open_worker on leases(worker) where status = 'open';
create index if not exists leases_type_taken on leases(type, taken);
create index if not exists leases_open_expires on leases(expires) where status = 'open';
create index if not exists leases_unbooked on leases(closed) where status = 'submitted' and pay_msat is not null and booked_at is null;
create index if not exists leases_answered on leases(worker, type, closed) where status = 'submitted';
create index if not exists tests_type on tests(type, served) where retired is null;
create index if not exists tasks_settled on tasks(type, settled_at) where test is null;
create index if not exists leases_type_closed on leases(type, closed);
create index if not exists leases_worker_taken on leases(worker, taken);
create index if not exists reviews_rejected on reviews(worker) where verdict = 'rejected';
create index if not exists tasks_unlaunched on tasks(settled_at) where standing = 1 and status = 'settled' and launched_at is null;
create index if not exists tasks_group on tasks(group_key, type) where group_key is not null;
create index if not exists task_types_owner on task_types(owner) where owner is not null;
create index if not exists task_group_status_key on task_group_status(type, group_key);
create index if not exists task_group_status_unlaunched on task_group_status(at) where status = 'submitted' and launched_at is null;
create index if not exists leases_kept on leases(worker, taken) where kept = 1;
create index if not exists leases_from on leases(from_lease) where from_lease is not null;
create index if not exists task_type_skills_skill on task_type_skills(skill);
create index if not exists worker_skill_progress_skill on worker_skill_progress(skill);
`;

/** The task side's tables brought to version 2, inside the file's one
 *  migration transaction (`TaskDb.migrate`): made when missing, columns
 *  added, a version 1 `tasks` rebuilt for its CHECKs, then the indexes.
 *  Safe to run on a file already at 2. */
export function taskSchema(db: TaskDb): void {
  const old = (db.prepare("select sql from sqlite_master where type = 'table' and name = 'tasks'").get() as Row | undefined)?.sql as string | undefined;
  if (old !== undefined && (!old.includes("'disputed'") || old.includes("unique (test, served_to)"))) {
    const cols = (db.prepare("pragma table_info(tasks)").all() as Row[]).map((r) => r.name as string).join(", ") || TASKS_V1_COLUMNS;
    db.exec(TASKS_TABLE("tasks_v2"));
    db.exec(`insert into tasks_v2 (${cols}) select ${cols} from tasks`);
    db.exec("drop table tasks");
    db.exec("alter table tasks_v2 rename to tasks");
  }
  const oldGroupStatus = (db.prepare("select sql from sqlite_master where type = 'table' and name = 'task_group_status'").get() as Row | undefined)?.sql as string | undefined;
  if (oldGroupStatus !== undefined && !oldGroupStatus.includes("'submitted'")) {
    db.exec(TASK_GROUP_STATUS_TABLE("task_group_status_v2"));
    db.exec(`insert into task_group_status_v2 (${TASK_GROUP_STATUS_V1_COLUMNS}) select ${TASK_GROUP_STATUS_V1_COLUMNS} from task_group_status order by rowid`);
    db.exec("drop table task_group_status");
    db.exec("alter table task_group_status_v2 rename to task_group_status");
  }
  db.exec(SCHEMA);
  for (const [table, column, type] of ADDED) {
    const has = (db.prepare(`pragma table_info(${table})`).all() as Row[]).some((r) => r.name === column);
    if (!has) db.exec(`alter table ${table} add column ${column} ${type}`);
  }
  db.exec(INDEXES);
}

/** Rule 2's guard over `t` (a task) and `ty` (its type), for worker ?2 at
 *  ?3 among the types ?4: shared by `take` and `peek`. A task is takeable
 *  while its live and submitted leases are fewer than the answers it wants
 *  (`copies`, §7.6): one copy, while nobody holds it. A worker who had the
 *  task before is never handed it again — but for a type saved `retake`,
 *  where only their ANSWER, or a lease of theirs still live, stands in the
 *  way: one they passed on or let run out may be theirs again. */
/** A task `take` could hand worker ?2 at ?3, of the types in ?4, were they
 *  holding nothing: what the dashboard counts (`waitingFor`). */
const OPEN_TO = `t.status = 'open' and t.due > ?3 and ty.enabled = 1 and t.test is null and t.standing is null
            and t.type in (select value from json_each(?4))
            and not exists (select 1 from leases l where l.task = t.id and l.worker = ?2
                             and (ty.retake is null or l.status = 'submitted' or (l.status = 'open' and l.expires > ?3)))
            and (select count(*) from leases l where l.task = t.id
                  and (l.status = 'submitted' or (l.status = 'open' and l.expires > ?3))) < t.copies`;
const TAKEABLE = `${OPEN_TO}
            and not exists (select 1 from leases l where l.worker = ?2 and l.status = 'open' and l.expires > ?3 and l.kept is null)`;
/** The order tasks are handed out in: the ones worker ?2 never had first,
 *  oldest first; then, of a `retake` type, the ones they let go, the one
 *  let go longest ago first — so passing on a task brings the next one,
 *  never the same one straight back. */
const HAND_OUT = `(select coalesce(l.closed, l.expires) from leases l where l.task = t.id and l.worker = ?2), t.seq`;

export class SqliteTaskStore implements TaskStore {
  private readonly s: Record<string, StatementSync>;

  /** On a file `taskSchema` brought to version 2. */
  constructor(private readonly db: TaskDb) {
    const p = (sql: string) => db.prepare(sql);
    this.s = {
      types: p("select * from task_types order by name"),
      type: p("select * from task_types where name = ?"),
      putType: p(
        `insert into task_types (name, app, answer, lease_seconds, within_hours, enabled, changed_at, changed_by, pay_msat, pay_unit, hold_hours, tests, copies, invite_only, attachments, standing, round_rule, on_group_submit, title, intro, limits, check_rule, pay_on, starter, retake, pick, owner, keep, pay_per)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict (name) do update set app = excluded.app, answer = excluded.answer, lease_seconds = excluded.lease_seconds,
           within_hours = excluded.within_hours, enabled = excluded.enabled, changed_at = excluded.changed_at, changed_by = excluded.changed_by,
           pay_msat = excluded.pay_msat, pay_unit = excluded.pay_unit, hold_hours = excluded.hold_hours, tests = excluded.tests, copies = excluded.copies,
           invite_only = excluded.invite_only, attachments = excluded.attachments, standing = excluded.standing, round_rule = excluded.round_rule, on_group_submit = excluded.on_group_submit, title = excluded.title, intro = excluded.intro, limits = excluded.limits, check_rule = excluded.check_rule,
           pay_on = excluded.pay_on, starter = excluded.starter, retake = excluded.retake, pick = excluded.pick, owner = excluded.owner,
           keep = excluded.keep, pay_per = excluded.pay_per`,
      ),
      deleteType: p("delete from task_types where name = ?"),
      openOfType: p("select 1 from tasks where type = ? and status = 'open' limit 1"),
      insertTask: p(
        `insert into tasks (id, type, workflow, run_id, path, show, files, root, job, status, created, due, copies, payer)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)
         on conflict (workflow, run_id, path) do nothing`,
      ),
      byKey: p("select * from tasks where workflow = ? and run_id = ? and path = ?"),
      task: p("select * from tasks where id = ?"),
      lease: p("select * from leases where id = ?"),
      // The one task in a worker's hand: never a kept lease, which is beside it.
      heldBy: p("select * from leases where worker = ? and status = 'open' and expires > ? and kept is null order by taken limit 1"),
      // Rule 2 in one statement: the oldest open task not past due, of a
      // type asked for and enabled, that this worker never held and nobody
      // holds now — while this worker holds nothing live — and never a test
      // instance (§7.1). The type's pay is stamped on the lease (§8.1): what
      // the answer earns, whatever the type's pay becomes after.
      // `or replace`: a `retake` type's task taken again puts the new lease
      // in the place of the dead one (`unique (task, worker)`: one row a
      // task and worker). The guard lets no other conflict through.
      // ?5: the one task a worker picked, or null for the next.
      take: p(
        `insert or replace into leases (id, task, worker, type, taken, expires, status, pay_msat)
         select ?1, t.id, ?2, t.type, ?3, ?3 + ty.lease_seconds * 1000, 'open', case when ty.pay_msat > 0 then ty.pay_msat end
           from tasks t join task_types ty on ty.name = t.type
          where ${TAKEABLE} and (?5 is null or t.id = ?5)
          order by ${HAND_OUT}
          limit 1`,
      ),
      // The same guard, read only: the type `take` would hand out (§7.2).
      peek: p(`select t.type from tasks t join task_types ty on ty.name = t.type where ${TAKEABLE} order by ${HAND_OUT} limit 1`),
      waitingFor: p(`select t.type, count(*) n from tasks t join task_types ty on ty.name = t.type where ${OPEN_TO} group by t.type`),
      // The same tasks, in the order `take` hands them out: what a worker picks from.
      openFor: p(`select t.* from tasks t join task_types ty on ty.name = t.type where ${OPEN_TO} order by ${HAND_OUT} limit ?5`),
      // A kept lease keeps the files saved to it (?5 is a one-go answer's).
      // ?6: its stamp is for each file (`TaskType.payPer`), so what it earns
      // is the stamp times the files it holds: none, nothing.
      submit: p(
        `update leases set status = 'submitted', closed = ?1, answer = ?4,
                attachments = case when kept = 1 then attachments else ?5 end,
                pay_msat = case when ?6 is null then pay_msat else nullif(pay_msat * json_array_length(coalesce(attachments, '[]')), 0) end
          where id = ?2 and worker = ?3 and status = 'open' and expires > ?1`,
      ),
      settle: p("update tasks set status = 'settled', settled_at = ?1, answer = ?2, by = ?3 where id = ?4 and status = 'open' and due > ?1"),
      // Copies (§7.6): the answers in the order given; a decision, each
      // guarded by the task still open and wanting the answers decided on.
      answers: p("select * from leases where task = ? and status = 'submitted' order by closed, taken, rowid"),
      agreed: p("update tasks set status = 'settled', settled_at = ?1, answer = ?2, by = ?3 where id = ?4 and status = 'open' and copies = ?5"),
      disputed: p("update tasks set status = 'disputed', settled_at = ?1 where id = ?2 and status = 'open' and copies = ?3"),
      more: p("update tasks set copies = copies + 1 where id = ?1 and status = 'open' and copies = ?2"),
      agrees: p("update leases set agrees = ? where id = ?"),
      undecided: p(
        `select * from tasks t where t.status = 'open' and t.copies > 1 and t.test is null
           and (select count(*) from leases l where l.task = t.id and l.status = 'submitted') >= t.copies
         order by t.seq limit ?`,
      ),
      skip: p("update leases set status = 'skipped', closed = ?1, reason = ?2 where id = ?3 and worker = ?4 and status = 'open' and expires > ?1"),
      release: p(
        `update leases set status = 'expired', closed = ?1, reason = ?2
          where worker = ?3 and status = 'open' and (?4 is null or type in (select value from json_each(?4)))`,
      ),
      openById: p("select * from tasks where id = ? and status = 'open' and test is null and standing is null"),
      openByRun: p("select * from tasks where workflow = ? and run_id = ? and status = 'open' and test is null and standing is null order by seq"),
      due: p("select * from tasks where status = 'open' and due <= ? and test is null and standing is null order by seq"),
      close: p("update tasks set status = ?, settled_at = ? where id = ? and status = 'open'"),
      closeLeases: p("update leases set status = 'expired', closed = ?, reason = ? where task = ? and status = 'open'"),
      staleLeases: p("update leases set status = 'expired', closed = ?1 where status = 'open' and expires <= ?1"),
      leasesOf: p("select * from leases where task in (select value from json_each(?)) order by taken, rowid"),
      // §9.4's reads: a worker's leases, and each type's queue.
      byIds: p("select * from tasks where id in (select value from json_each(?))"),
      recentLeases: p("select * from leases where worker = ? order by taken desc, rowid desc limit ?"),
      recentWorked: p("select * from leases where worker = ? and status in ('open', 'submitted') order by taken desc, rowid desc limit ?"),
      submittedCount: p("select count(*) as n from leases where worker = ? and status = 'submitted'"),
      answeredSince: p("select worker, count(*) n from leases where status = 'submitted' and closed >= ? group by worker"),
      holdingNow: p("select worker, type from leases where status = 'open' and expires > ? and kept is null"),
      totals: p(
        `select l.type, l.worker, sum(l.status = 'submitted') answered, sum(l.status = 'open' and l.expires > ?3) open,
                coalesce(sum(case when l.status = 'submitted' then max(0, coalesce(l.closed, l.taken) - l.taken) end), 0) work_ms,
                coalesce(sum(case when l.status = 'submitted' then l.pay_msat end), 0) pay_msat,
                coalesce(sum(case when l.status = 'open' and l.expires > ?3 then l.pay_msat end), 0) open_pay_msat
           from leases l
           left join tasks t on t.id = l.task
           left join tests te on te.id = t.test
          where l.type in (select value from json_each(?1)) and l.taken >= ?2 and (?4 is null or l.worker = ?4)
            and (te.kind is null or te.kind <> 'practice')
          group by l.type, l.worker`,
      ),
      workerWeek: p(
        `select type, sum(status = 'submitted') answered, sum(status = 'skipped') skipped,
                sum((status = 'expired' and reason is null) or (status = 'open' and expires <= ?3)) lost
           from leases where worker = ?1 and taken >= ?2 group by type`,
      ),
      queueOpen: p(
        `select count(*) open,
                sum(not exists (select 1 from leases l where l.task = t.id and l.status = 'open' and l.expires > ?2)) waiting,
                min(case when not exists (select 1 from leases l where l.task = t.id and l.status = 'open' and l.expires > ?2) then t.created end) oldest,
                sum(t.due <= ?3) due_soon, sum(t.due <= ?4) due_hour
           from tasks t where t.type = ?1 and t.status = 'open' and t.test is null and t.due > ?2`,
      ),
      queueHolding: p("select count(*) n from leases where type = ?1 and status = 'open' and expires > ?2"),
      // §9.6: the answers of its real tasks with no verdict (the list's `review=none`, counted).
      queueUnreviewed: p(
        `select count(*) n from leases l join tasks t on t.id = l.task
          where l.type = ?1 and l.status = 'submitted' and t.test is null
            and not exists (select 1 from reviews r where r.task = l.task and r.worker = l.worker)`,
      ),
      holdingAll: p("select count(*) n from leases where status = 'open' and expires > ? and kept is null"),
      // Each window as a sum over the week's rows: ?2 the hour's start, ?3
      // the day's, ?4 the week's, ?5 now.
      queueLeft: p(
        `select status, sum(settled_at >= ?2) hour, sum(settled_at >= ?3) day, count(*) week
           from tasks where type = ?1 and test is null and standing is null and status in ('expired', 'cancelled', 'disputed') and settled_at >= ?4
          group by status`,
      ),
      queuePastDue: p(
        `select sum(due >= ?2) hour, sum(due >= ?3) day, count(*) week
           from tasks where type = ?1 and status = 'open' and test is null and standing is null and due <= ?5 and due >= ?4`,
      ),
      queueLeases: p(
        `select case when l.status = 'expired' and l.reason is null then 'lost' else l.status end kind,
                sum(l.closed >= ?2) hour, sum(l.closed >= ?3) day, count(*) week
           from leases l join tasks t on t.id = l.task and t.test is null
          where l.type = ?1 and l.closed >= ?4 and (l.status in ('submitted', 'skipped') or (l.status = 'expired' and l.reason is null))
          group by kind`,
      ),
      queueLeasesOut: p(
        `select sum(l.expires >= ?2) hour, sum(l.expires >= ?3) day, count(*) week
           from leases l join tasks t on t.id = l.task and t.test is null
          where l.type = ?1 and l.status = 'open' and l.expires <= ?5 and l.expires >= ?4`,
      ),
      // The newest answers of the week: the newest of an hour or a day are
      // among them, so one read serves all three windows.
      queueToAnswer: p(
        "select settled_at at, settled_at - created ms from tasks where type = ?1 and test is null and status = 'settled' and settled_at >= ?2 order by settled_at desc limit ?3",
      ),
      queueWork: p(
        `select l.closed at, l.closed - l.taken ms from leases l join tasks t on t.id = l.task and t.test is null
          where l.type = ?1 and l.status = 'submitted' and l.closed >= ?2 order by l.closed desc limit ?3`,
      ),
      booked: p("update leases set booked_at = ? where id = ? and booked_at is null"),
      // What earns now (`earnsNow`, the memory store's one rule): never a
      // rejected answer; on a type that pays on ok, an answer with an ok, or
      // a test's graded pass or error.
      unbooked: p(
        `select l.* from leases l
          where l.status = 'submitted' and l.pay_msat is not null and l.booked_at is null
            and not exists (select 1 from reviews r where r.task = l.task and r.worker = l.worker and r.verdict = 'rejected')
            and (not exists (select 1 from task_types k where k.name = l.type and k.pay_on = 'ok')
              or exists (select 1 from reviews r where r.task = l.task and r.worker = l.worker and r.verdict = 'ok')
              or exists (select 1 from tasks t where t.id = l.task and t.grade in ('pass', 'error')))
          order by l.closed limit ?`,
      ),
      pendingPay: p(
        `select coalesce(sum(l.pay_msat), 0) msat from leases l
          join task_types k on k.name = l.type and k.pay_on = 'ok'
          where l.worker = ? and l.status = 'submitted' and l.pay_msat is not null and l.booked_at is null
            and not exists (select 1 from reviews r where r.task = l.task and r.worker = l.worker and r.verdict = 'rejected')
            and not exists (select 1 from tasks t where t.id = l.task and t.grade = 'fail')`,
      ),
      // An open instance (§7.1) or standing task (§5.7) whose lease is no
      // longer live closes.
      deadInstances: p(
        `select id from tasks where (test is not null or standing = 1) and status = 'open'
          and not exists (select 1 from leases l where l.task = tasks.id and l.status = 'open' and l.expires > ?1)`,
      ),
      // §5.7: a standing task, made with its lease in `takeStanding`.
      insertStanding: p(
        `insert into tasks (id, type, workflow, run_id, path, show, files, root, status, created, due, standing)
         values (?, ?, ?, ?, ?, ?, '[]', 'run', 'open', ?, ?, 1)
         on conflict (workflow, run_id, path) do nothing`,
      ),
      launched: p("update tasks set launched_at = ? where id = ? and standing = 1 and launched_at is null"),
      unlaunched: p("select * from tasks where standing = 1 and status = 'settled' and launched_at is null order by settled_at limit ?"),
      setGroupStatus: p("insert into task_group_status (type, group_key, status, why, by, at, launched_at) values (?, ?, ?, ?, ?, ?, ?)"),
      groupSubmitLaunched: p("update task_group_status set launched_at = ? where rowid = ? and status = 'submitted' and launched_at is null"),
      unlaunchedGroupSubmits: p(
        `select s.rowid as id, s.type, s.group_key, s.status, s.why, s.by, s.at
           from task_group_status s
           join task_types k on k.name = s.type and k.on_group_submit is not null
          where s.status = 'submitted' and s.launched_at is null
            and s.rowid = (select max(rowid) from task_group_status where type = s.type and group_key = s.group_key)
          order by s.at, s.rowid
          limit ?`,
      ),
      reply: p("update tasks set reply = coalesce(?, reply), group_key = coalesce(?, group_key) where id = ? and status = 'settled' and test is null"),
      // §7.2's takeTest: the check tests this worker may be served, least-served first.
      servable: p(
        `select * from tests x
          where x.type = ?1 and x.kind = 'check' and x.ready = 1 and x.retired is null
            and (x.from_worker is null or x.from_worker <> ?2)
            and (x.from_task is null or not exists (select 1 from leases l where l.task = x.from_task and l.worker = ?2 and l.status = 'submitted'))
            and not exists (select 1 from tasks t where t.test = x.id and t.served_to = ?2)
          order by x.served, x.rowid
          limit 1000`,
      ),
      // Practice tests: repeatable, least-recently-served first for this worker.
      servablePractice: p(
        `select x.*, coalesce((select max(t.seq) from tasks t where t.test = x.id and t.served_to = ?2), 0) as last_seq
           from tests x
          where x.type = ?1 and x.kind = 'practice' and x.ready = 1 and x.retired is null
          order by last_seq, x.served, x.rowid
          limit 1000`,
      ),
      insertInstance: p(
        `insert into tasks (id, type, workflow, run_id, path, show, files, root, status, created, due, test, served_to)
         values (?1, ?2, '', ?1, '', ?3, ?4, 'test', 'open', ?5, ?6, ?7, ?8)`,
      ),
      insertLease: p(
        `insert into leases (id, task, worker, type, taken, expires, status, pay_msat)
         values (?, ?, ?, ?, ?, ?, 'open', ?)`,
      ),
      // A kept lease (docs/tasks.md "Kept tasks"): no timer, and what a fix
      // starts with.
      insertKept: p(
        `insert into leases (id, task, worker, type, taken, expires, status, pay_msat, kept, from_lease, answer, attachments)
         values (?, ?, ?, ?, ?, ?, 'open', ?, 1, ?, ?, ?)`,
      ),
      keep: p("update leases set answer = ?1, attachments = ?2 where id = ?3 and worker = ?4 and status = 'open' and kept = 1 and expires > ?5"),
      // ?4: only ones in progress that hold nothing yet.
      keptBy: p(
        `select * from leases where worker = ?1 and kept = 1 and status in ('open', 'submitted')
            and (?2 is null or type in (select value from json_each(?2)))
            and (?4 is null or (status = 'open' and attachments is null and answer is null and from_lease is null))
          order by taken desc, rowid desc limit ?3`,
      ),
      keptFrom: p("select * from leases where from_lease = ? and status in ('open', 'submitted') order by taken desc, rowid desc limit 1"),
      // The fix started from an answer (its task and worker), open or handed in.
      fixOfAnswer: p(
        `select f.id from leases a join leases f on f.from_lease = a.id
          where a.task = ? and a.worker = ? and a.status = 'submitted' and f.status in ('open', 'submitted') limit 1`,
      ),
      served: p("update tests set served = served + 1 where id = ?"),
      insertTest: p(
        `insert into tests (id, type, kind, show, files, expected, explain, grade, from_task, from_worker, ready, created, created_by)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      test: p("select * from tests where id = ?"),
      editTest: p("update tests set kind = ?, show = ?, expected = ?, explain = ?, grade = ? where id = ? and served = 0 and retired is null"),
      readyTest: p("update tests set ready = 1 where id = ? and ready = 0"),
      retireTest: p("update tests set retired = ?, retired_by = ? where id = ? and retired is null"),
      retireTestsOf: p("update tests set retired = ?, retired_by = ? where type = ? and retired is null"),
      readyTests: p("select count(*) as n from tests where type = ? and kind = ? and ready = 1 and retired is null"),
      testCounts: p(
        `select test, sum(grade = 'pass') as passed, sum(grade = 'fail') as failed, sum(grade = 'error') as errors
           from tasks where test in (select value from json_each(?)) group by test`,
      ),
      testInstances: p(
        `select t.*, l.id as lease_id from tasks t left join leases l on l.task = t.id and l.worker = t.served_to
          where t.test = ? order by t.seq desc`,
      ),
      gradeNotes: p("select id, grade_note from tasks where id in (select value from json_each(?)) and grade_note is not null"),
      grade: p("update tasks set grade = ?, graded_at = ?, grade_note = ? where id = ? and test is not null and status = 'settled' and grade is null"),
      ungraded: p("select * from tasks where test is not null and status = 'settled' and grade is null order by settled_at limit ?"),
      // §7.5: per worker and type since the grant, the newest `window`
      // graded check instances, every pass and fail, errors, pending, the real
      // tasks answered, and submitted practice answers (separately).
      // §9.6: an answer to a real task rejected in review is in the window
      // as a fail, by when it was answered; qualifying (`graded_all`)
      // counts check tests alone.
      standingGraded: p(
        `with p as (select json_extract(value, '$.worker') as worker, json_extract(value, '$.type') as type,
                           json_extract(value, '$.since') as since, json_extract(value, '$.window') as win from json_each(?1)),
              x as (select t.served_to as worker, t.type as type, t.grade as grade, 0 as review, p.win as win, t.settled_at as at, t.seq as seq
                      from tasks t join tests te on te.id = t.test join p on t.served_to = p.worker and t.type = p.type
                     where t.test is not null and te.kind = 'check' and t.status = 'settled' and t.settled_at >= p.since and t.grade in ('pass', 'fail')
                    union all
                    select r.worker, l.type, 'fail', 1, p.win, l.closed, t.seq
                      from reviews r join p on r.worker = p.worker
                      join leases l on l.task = r.task and l.worker = r.worker and l.type = p.type
                      join tasks t on t.id = r.task
                     where r.verdict = 'rejected' and l.status = 'submitted' and l.closed >= p.since and t.test is null),
              g as (select *, row_number() over (partition by worker, type order by at desc, seq desc) as rn from x)
         select worker, type, sum(rn <= win) as graded, sum(rn <= win and grade = 'pass') as passed,
                sum(rn <= win and review = 1) as rejected, sum(review = 0) as graded_all
           from g group by worker, type`,
      ),
      putReview: p(
        `insert into reviews (task, worker, verdict, why, marks, by, at) values (?, ?, ?, ?, ?, ?, ?)
         on conflict (task, worker) do update set verdict = excluded.verdict, why = excluded.why, marks = excluded.marks, by = excluded.by, at = excluded.at`,
      ),
      reviewOf: p("select * from reviews where task = ? and worker = ?"),
      reviewsOf: p("select * from reviews where task in (select value from json_each(?))"),
      standingOther: p(
        `with p as (select json_extract(value, '$.worker') as worker, json_extract(value, '$.type') as type,
                           json_extract(value, '$.since') as since from json_each(?1))
         select t.served_to as worker, t.type as type, sum(t.grade = 'error') as errors, sum(t.grade is null) as pending
           from tasks t join tests te on te.id = t.test join p on t.served_to = p.worker and t.type = p.type
          where t.test is not null and te.kind = 'check' and t.status = 'settled' and t.settled_at >= p.since
          group by t.served_to, t.type`,
      ),
      standingReal: p(
        `with p as (select json_extract(value, '$.worker') as worker, json_extract(value, '$.type') as type,
                           json_extract(value, '$.since') as since from json_each(?1))
         select l.worker as worker, l.type as type, count(*) as real
           from leases l join p on l.worker = p.worker and l.type = p.type join tasks t on t.id = l.task
          where l.status = 'submitted' and l.closed >= p.since and t.test is null
          group by l.worker, l.type`,
      ),
      standingPracticed: p(
        `with p as (select json_extract(value, '$.worker') as worker, json_extract(value, '$.type') as type,
                           json_extract(value, '$.since') as since from json_each(?1))
         select t.served_to as worker, t.type as type, count(*) as practiced
           from tasks t join tests te on te.id = t.test join p on t.served_to = p.worker and t.type = p.type
          where t.test is not null and te.kind = 'practice' and t.status = 'settled' and t.settled_at >= p.since
          group by t.served_to, t.type`,
      ),
      skills: p("select * from skills order by slug"),
      skill: p("select * from skills where slug = ?"),
      putSkill: p(
        `insert into skills (slug, owner, title, description, tutorial, tutorial_version, required_version, enabled, changed_at, changed_by)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict (slug) do update set
           owner = excluded.owner,
           title = excluded.title,
           description = excluded.description,
           tutorial = excluded.tutorial,
           tutorial_version = excluded.tutorial_version,
           required_version = excluded.required_version,
           enabled = excluded.enabled,
           changed_at = excluded.changed_at,
           changed_by = excluded.changed_by`,
      ),
      deleteSkill: p("delete from skills where slug = ?"),
      deleteTaskTypeSkillsBySkill: p("delete from task_type_skills where skill = ?"),
      deleteTaskTypeSkillsByType: p("delete from task_type_skills where task_type = ?"),
      deleteProgressBySkill: p("delete from worker_skill_progress where skill = ?"),
      taskTypeSkillsAll: p("select * from task_type_skills order by task_type, sort_order, skill"),
      taskTypeSkillsOf: p("select * from task_type_skills where task_type = ? order by sort_order, skill"),
      insertTaskTypeSkill: p(
        `insert into task_type_skills (task_type, skill, sort_order, changed_at, changed_by)
         values (?, ?, ?, ?, ?)`,
      ),
      progressOfActor: p("select * from worker_skill_progress where actor = ?"),
      progressOfActorSkills: p("select * from worker_skill_progress where actor = ?1 and skill in (select value from json_each(?2))"),
      putProgress: p(
        `insert into worker_skill_progress (actor, skill, tutorial_version, completed_at, completed_via)
         values (?, ?, ?, ?, ?)
         on conflict (actor, skill) do update set
           tutorial_version = excluded.tutorial_version,
           completed_at = excluded.completed_at,
           completed_via = excluded.completed_via`,
      ),
      progressRow: p("select * from worker_skill_progress where actor = ? and skill = ?"),
      skillCompletionCounts: p("select skill, count(*) as n from worker_skill_progress group by skill"),
    };
  }

  async types(): Promise<TaskType[]> {
    return (this.s.types.all() as Row[]).map(typeOf);
  }

  async type(name: string): Promise<TaskType | undefined> {
    const row = this.s.type.get(name) as Row | undefined;
    return row ? typeOf(row) : undefined;
  }

  async putType(t: TaskType): Promise<TaskType> {
    return this.db.tx(() => {
      this.s.putType.run(
        t.name,
        t.app,
        JSON.stringify(t.answer),
        t.leaseSeconds,
        t.withinHours,
        t.enabled ? 1 : 0,
        t.changedAt,
        t.changedBy ?? null,
        payMsatOf(t) ?? null,
        localTextToSql(t.payUnit),
        t.holdHours,
        t.tests ? JSON.stringify(t.tests) : null,
        t.copies ? JSON.stringify(t.copies) : null,
        t.open === false ? 1 : null,
        t.attachments ? JSON.stringify(t.attachments) : null,
        t.standing ? JSON.stringify(t.standing) : null,
        t.round ? JSON.stringify(t.round) : null,
        t.onGroupSubmit ? JSON.stringify(t.onGroupSubmit) : null,
        localTextToSql(t.title),
        localTextToSql(t.intro),
        t.limits ? JSON.stringify(t.limits) : null,
        t.check ? JSON.stringify(t.check) : null,
        t.payOn ?? null,
        t.starter ? 1 : null,
        t.retake ? 1 : null,
        t.pick ? 1 : null,
        t.owner ?? null,
        t.keep ? 1 : null,
        t.payPer ?? null,
      );
      return typeOf(this.s.type.get(t.name) as Row);
    });
  }

  async deleteType(name: string): Promise<"deleted" | "missing" | "in_use"> {
    return this.db.tx(() => {
      if (!this.s.type.get(name)) return "missing";
      if (this.s.openOfType.get(name)) return "in_use";
      this.s.deleteTaskTypeSkillsByType.run(name);
      this.s.deleteType.run(name);
      return "deleted";
    });
  }

  async ensure(t: NewTask): Promise<{ task: TaskRecord; created: boolean }> {
    return this.db.tx(() => {
      const changed = this.s.insertTask.run(
        t.id,
        t.type,
        t.workflow,
        t.runId,
        t.path,
        JSON.stringify(t.show ?? null),
        JSON.stringify(t.files),
        t.job === undefined ? "run" : "job",
        t.job ?? null,
        t.created,
        t.due,
        t.copies ?? 1,
        t.payer ?? null,
      ).changes;
      return { task: taskOf(this.s.byKey.get(t.workflow, t.runId, t.path) as Row), created: Number(changed) === 1 };
    });
  }

  async task(id: string): Promise<TaskRecord | undefined> {
    const row = this.s.task.get(id) as Row | undefined;
    return row ? taskOf(row) : undefined;
  }

  async byKey(workflow: string, runId: string, path: string): Promise<TaskRecord | undefined> {
    const row = this.s.byKey.get(workflow, runId, path) as Row | undefined;
    return row ? taskOf(row) : undefined;
  }

  async list(q: TaskListQuery = {}): Promise<TaskRecord[]> {
    const where: string[] = [];
    const args: Array<string | number> = [];
    const eq = (col: string, v: string | undefined) => {
      if (v === undefined || v === "") return;
      where.push(`${col} = ?`);
      args.push(v);
    };
    eq("type", q.type);
    eq("status", q.status);
    eq("workflow", q.workflow);
    eq("run_id", q.runId);
    eq("group_key", q.group);
    if (q.test !== undefined) where.push(q.test ? "test is not null" : "test is null");
    if (q.by) {
      // Any answer of theirs, a copy's too (`leases_answered`).
      where.push("id in (select task from leases where worker = ? and status = 'submitted')");
      args.push(q.by);
    }
    if (q.review !== undefined) {
      // §9.6: an answer (that actor's, with `by`) with no verdict, or one
      // marked so; a test instance is graded, never reviewed.
      const whose = q.by ? " and l.worker = ?" : "";
      where.push(
        q.review === "none"
          ? `test is null and exists (select 1 from leases l where l.task = tasks.id and l.status = 'submitted'${whose}
               and not exists (select 1 from reviews r where r.task = l.task and r.worker = l.worker))`
          : `test is null and exists (select 1 from reviews r join leases l on l.task = r.task and l.worker = r.worker
               where r.task = tasks.id and r.verdict = ? and l.status = 'submitted'${whose})`,
      );
      if (q.review !== "none") args.push(q.review);
      if (q.by) args.push(q.by);
    }
    if (q.before !== undefined) {
      where.push("seq < ?");
      args.push(q.before);
    }
    const sql = `select * from tasks ${where.length ? `where ${where.join(" and ")}` : ""} order by seq desc limit ?`;
    return (this.db.prepare(sql).all(...args, pageLimit(q.limit)) as Row[]).map(taskOf);
  }

  async leasesOf(taskIds: string[]): Promise<Lease[]> {
    if (!taskIds.length) return [];
    return (this.s.leasesOf.all(JSON.stringify(taskIds)) as Row[]).map(leaseOf);
  }

  async byIds(ids: string[]): Promise<TaskRecord[]> {
    if (!ids.length) return [];
    return (this.s.byIds.all(JSON.stringify(ids)) as Row[]).map(taskOf);
  }

  async recentLeases(worker: string, limit: number, o: { worked?: boolean } = {}): Promise<Lease[]> {
    return ((o.worked ? this.s.recentWorked : this.s.recentLeases).all(worker, Math.max(0, Math.floor(limit))) as Row[]).map(leaseOf);
  }

  async submittedCount(worker: string): Promise<number> {
    return Number((this.s.submittedCount.get(worker) as Row).n);
  }

  async workersNow(since: number, now: number): Promise<{ answered: Record<string, number>; holding: Record<string, string> }> {
    const answered: Record<string, number> = {};
    for (const r of this.s.answeredSince.all(since) as Row[]) answered[r.worker as string] = Number(r.n);
    const holding: Record<string, string> = {};
    for (const r of this.s.holdingNow.all(now) as Row[]) holding[r.worker as string] = r.type as string;
    return { answered, holding };
  }

  async totals(q: { types: string[]; worker?: string; since: number; now: number }): Promise<LeaseTotals[]> {
    return (this.s.totals.all(JSON.stringify(q.types), q.since, q.now, q.worker ?? null) as Row[]).map((r) => ({
      type: r.type as string,
      worker: r.worker as string,
      answered: Number(r.answered ?? 0),
      open: Number(r.open ?? 0),
      workMs: Number(r.work_ms ?? 0),
      payMsat: Number(r.pay_msat ?? 0),
      openPayMsat: Number(r.open_pay_msat ?? 0),
    }));
  }

  async workerWeek(worker: string, since: number, now: number): Promise<Record<string, WorkerWeek>> {
    const out: Record<string, WorkerWeek> = {};
    for (const r of this.s.workerWeek.all(worker, since, now) as Row[]) {
      out[r.type as string] = { answered: Number(r.answered ?? 0), skipped: Number(r.skipped ?? 0), lost: Number(r.lost ?? 0) };
    }
    return out;
  }

  async stats(o: { types: string[]; now: number }): Promise<{ types: QueueCounts[]; holding: number }> {
    const { now } = o;
    const hour = now - STATS_WINDOWS.hour;
    const day = now - STATS_WINDOWS.day;
    const week = now - STATS_WINDOWS.week;
    const n = (v: unknown) => Number(v ?? 0);
    // Synchronous on the one connection, so the counts are of one moment.
    const types = o.types.map((type): QueueCounts => {
        const open = this.s.queueOpen.get(type, now, now + DUE_SOON_MS, now + STATS_WINDOWS.hour) as Row;
        const windows = {} as Record<StatsWindow, WindowCounts>;
        for (const w of Object.keys(STATS_WINDOWS) as StatsWindow[]) {
          windows[w] = { answered: 0, expired: 0, cancelled: 0, disputed: 0, skipped: 0, leasesLost: 0, toAnswer: [], work: [] };
        }
        const add = (rows: Row[], key: (r: Row) => keyof WindowCounts | undefined) => {
          for (const r of rows) {
            const k = key(r);
            if (!k) continue;
            for (const w of Object.keys(STATS_WINDOWS) as StatsWindow[]) (windows[w][k] as number) += n(r[w]);
          }
        };
        add(this.s.queueLeft.all(type, hour, day, week) as Row[], (r) => r.status as "expired" | "cancelled" | "disputed");
        add(this.s.queuePastDue.all(type, hour, day, week, now) as Row[], () => "expired");
        add(this.s.queueLeases.all(type, hour, day, week) as Row[], (r) => (r.kind === "submitted" ? "answered" : r.kind === "skipped" ? "skipped" : "leasesLost"));
        add(this.s.queueLeasesOut.all(type, hour, day, week, now) as Row[], () => "leasesLost");
        const times = (rows: Row[], k: "toAnswer" | "work") => {
          for (const r of rows) {
            for (const w of Object.keys(STATS_WINDOWS) as StatsWindow[]) if (n(r.at) >= now - STATS_WINDOWS[w]) windows[w][k].push(n(r.ms));
          }
        };
        times(this.s.queueToAnswer.all(type, week, STATS_SAMPLE) as Row[], "toAnswer");
        times(this.s.queueWork.all(type, week, STATS_SAMPLE) as Row[], "work");
        const oldest = opt<number>(open.oldest);
        return {
          type,
          waiting: n(open.waiting),
          working: n(open.open) - n(open.waiting),
          ...(oldest !== undefined ? { oldestCreated: oldest } : {}),
          dueSoon: n(open.due_soon),
          dueHour: n(open.due_hour),
          holding: n((this.s.queueHolding.get(type, now) as Row).n),
          unreviewed: n((this.s.queueUnreviewed.get(type) as Row).n),
          windows,
        };
      });
    return { types, holding: n((this.s.holdingAll.get(now) as Row).n) };
  }

  async lease(id: string): Promise<Lease | undefined> {
    const row = this.s.lease.get(id) as Row | undefined;
    return row ? leaseOf(row) : undefined;
  }

  async heldBy(worker: string, now: number): Promise<Lease | undefined> {
    const row = this.s.heldBy.get(worker, now) as Row | undefined;
    return row ? leaseOf(row) : undefined;
  }

  async take(o: { worker: string; types: string[]; id: string; now: number; task?: string }): Promise<Lease | undefined> {
    if (!o.types.length) return undefined;
    return this.db.tx(() => {
      const changed = this.s.take.run(o.id, o.worker, o.now, JSON.stringify(o.types), o.task ?? null).changes;
      return Number(changed) === 1 ? leaseOf(this.s.lease.get(o.id) as Row) : undefined;
    });
  }

  async openFor(o: { worker: string; types: string[]; now: number; limit: number }): Promise<TaskRecord[]> {
    if (!o.types.length) return [];
    return (this.s.openFor.all(null, o.worker, o.now, JSON.stringify(o.types), o.limit) as Row[]).map(taskOf);
  }

  async waitingFor(o: { worker: string; types: string[]; now: number }): Promise<Record<string, number>> {
    if (!o.types.length) return {};
    const out: Record<string, number> = {};
    for (const r of this.s.waitingFor.all(null, o.worker, o.now, JSON.stringify(o.types)) as Row[]) out[r.type as string] = Number(r.n);
    return out;
  }

  async settle(o: Parameters<TaskStore["settle"]>[0]): Promise<SettleResult | undefined> {
    try {
      return this.db.tx(() => {
        const l = this.s.lease.get(o.lease) as Row | undefined;
        if (!l) return undefined;
        const t = this.s.task.get(l.task as string) as Row | undefined;
        const many = !!t && (t.copies as number) > 1 && t.test === null;
        // A copies task's answer stays on its lease (§7.6); one copy's is the task's.
        const files = o.attachments?.length ? JSON.stringify(o.attachments) : null;
        if (Number(this.s.submit.run(o.now, o.lease, o.worker, many ? JSON.stringify(o.answer) : null, files, o.perFile ? 1 : null).changes) !== 1) return undefined;
        if (!many) {
          // The task left `open` (or ran past due) while the lease was live:
          // nothing is written, the lease included.
          if (Number(this.s.settle.run(o.now, JSON.stringify(o.answer), o.worker, l.task as string).changes) !== 1) throw new Unsettled();
          return { task: taskOf(this.s.task.get(l.task as string) as Row) };
        }
        if (t!.status !== "open" || (t!.due as number) <= o.now) throw new Unsettled();
        const copies = t!.copies as number;
        const answers = (this.s.answers.all(t!.id as string) as Row[]).map(leaseOf);
        if (answers.length < copies) return { task: taskOf(t!) };
        const decision = o.decide?.(answers.map((a) => a.answer), copies);
        if (!decision) return { task: taskOf(t!), answers };
        if (!this.apply(t!.id as string, copies, answers, decision, o.now)) throw new Unsettled();
        return { task: taskOf(this.s.task.get(t!.id as string) as Row), answers: (this.s.answers.all(t!.id as string) as Row[]).map(leaseOf), decision };
      }, true);
    } catch (e) {
      if (e instanceof Unsettled) return undefined;
      throw e;
    }
  }

  async decide(o: { task: string; copies: number; decision: CopiesDecision; now: number }): Promise<TaskRecord | undefined> {
    return this.db.tx(() => {
      const t = this.s.task.get(o.task) as Row | undefined;
      if (!t || t.status !== "open" || t.copies !== o.copies || t.test !== null) return undefined;
      const answers = (this.s.answers.all(o.task) as Row[]).map(leaseOf);
      if (answers.length !== o.copies) return undefined;
      return this.apply(o.task, o.copies, answers, o.decision, o.now) ? taskOf(this.s.task.get(o.task) as Row) : undefined;
    }, true);
  }

  async undecided(limit: number): Promise<TaskRecord[]> {
    return (this.s.undecided.all(Math.max(0, Math.floor(limit))) as Row[]).map(taskOf);
  }

  /** Inside a transaction: a copies task's decision written (§7.6), guarded
   *  by the task still open and wanting `copies`. False when it was not. */
  private apply(task: string, copies: number, answers: Lease[], d: CopiesDecision, now: number): boolean {
    if (d.outcome === "more") return Number(this.s.more.run(task, copies).changes) === 1;
    if (d.outcome === "agreed") {
      const won = answers[d.index]!;
      if (Number(this.s.agreed.run(now, JSON.stringify(won.answer ?? null), won.worker, task, copies).changes) !== 1) return false;
    } else if (Number(this.s.disputed.run(now, task, copies).changes) !== 1) return false;
    answers.forEach((a, i) => this.s.agrees.run(d.outcome === "agreed" && d.agrees[i] === true ? 1 : 0, a.id));
    return true;
  }

  async skip(o: { lease: string; worker: string; reason?: string; now: number }): Promise<boolean> {
    return this.db.tx(() => {
      const ok = Number(this.s.skip.run(o.now, o.reason ?? null, o.lease, o.worker).changes) === 1;
      if (ok) this.closeInstances(o.now);
      return ok;
    });
  }

  async release(o: { worker: string; types?: string[]; reason: string; now: number }): Promise<number> {
    return this.db.tx(() => {
      const n = Number(this.s.release.run(o.now, o.reason, o.worker, o.types ? JSON.stringify(o.types) : null).changes);
      if (n) this.closeInstances(o.now);
      return n;
    });
  }

  async cancel(which: { id: string } | { workflow: string; runId: string }, now: number): Promise<TaskSettled[]> {
    return this.db.tx(() => {
      const rows = ("id" in which ? [this.s.openById.get(which.id)].filter(Boolean) : this.s.openByRun.all(which.workflow, which.runId)) as Row[];
      return rows.map((r) => this.close(r, "cancelled", now));
    });
  }

  async sweep(now: number): Promise<{ leases: number; expired: TaskSettled[] }> {
    return this.db.tx(() => {
      const expired = (this.s.due.all(now) as Row[]).map((r) => this.close(r, "expired", now));
      const leases = Number(this.s.staleLeases.run(now).changes);
      this.closeInstances(now);
      return { leases, expired };
    });
  }

  async booked(lease: string, at: number): Promise<void> {
    this.db.tx(() => this.s.booked.run(at, lease));
  }

  async unbooked(limit: number): Promise<Lease[]> {
    return (this.s.unbooked.all(Math.max(0, Math.floor(limit))) as Row[]).map(leaseOf);
  }

  async pendingPay(worker: string): Promise<number> {
    return Number((this.s.pendingPay.get(worker) as Row).msat);
  }

  // ── tests (§7) ────────────────────────────────────────────────────────

  async peek(o: { worker: string; types: string[]; now: number }): Promise<string | undefined> {
    if (!o.types.length) return undefined;
    // `TAKEABLE` numbers its parameters from ?2, as `take`'s does: ?1 is unused here.
    return (this.s.peek.get(null, o.worker, o.now, JSON.stringify(o.types)) as Row | undefined)?.type as string | undefined;
  }

  async takeTest(o: { worker: string; type: string; kind?: TestKind; lease: string; task: string; now: number; pick: (n: number) => number }): Promise<Lease | undefined> {
    return this.db.tx(() => {
      if (this.s.heldBy.get(o.worker, o.now)) return undefined;
      const kind = this.s.type.get(o.type) as Row | undefined;
      if (!kind || kind.enabled !== 1) return undefined;
      const testKind: TestKind = o.kind ?? "check";
      let test: Row;
      if (testKind === "practice") {
        const open = this.s.servablePractice.all(o.type, o.worker) as Row[];
        if (!open.length) return undefined;
        const ties = open.filter((x) => x.last_seq === open[0]!.last_seq && x.served === open[0]!.served);
        test = ties[pickIn(o.pick, ties.length)]!;
      } else {
        const open = this.s.servable.all(o.type, o.worker) as Row[];
        if (!open.length) return undefined;
        const ties = open.filter((x) => x.served === open[0]!.served);
        test = ties[pickIn(o.pick, ties.length)]!;
      }
      const expires = o.now + (kind.lease_seconds as number) * 1000;
      // An instance lives as long as its one lease.
      this.s.insertInstance.run(o.task, o.type, test.show as string, test.files as string, o.now, expires, test.id as string, o.worker);
      const pay = testKind === "practice" ? undefined : opt<number>(kind.pay_msat);
      this.s.insertLease.run(o.lease, o.task, o.worker, o.type, o.now, expires, pay !== undefined && pay > 0 ? pay : null);
      this.s.served.run(test.id as string);
      return leaseOf(this.s.lease.get(o.lease) as Row);
    });
  }

  // ── standing types (§5.7) ─────────────────────────────────────────────

  async takeStanding(o: Parameters<TaskStore["takeStanding"]>[0]): Promise<Lease | undefined> {
    return this.db.tx(() => {
      if (!o.kept && this.s.heldBy.get(o.worker, o.now)) return undefined;
      const kind = this.s.type.get(o.type) as Row | undefined;
      if (!kind || kind.enabled !== 1 || opt<string>(kind.standing) === undefined || (o.kept && !opt<number>(kind.keep))) return undefined;
      // A fix: of the worker's own handed-in one, sent back, and no other fix.
      let files = o.attachments;
      if (o.from !== undefined) {
        const row = this.s.lease.get(o.from) as Row | undefined;
        const src = row && leaseOf(row);
        if (!src || src.worker !== o.worker || !src.kept || src.status !== "submitted") return undefined;
        if (this.s.keptFrom.get(src.id)) return undefined;
        const verdict = this.s.reviewOf.get(src.task, o.worker) as Row | undefined;
        if (verdict?.verdict !== "rejected") return undefined;
        files = fixFiles(src.attachments ?? [], o.attachments, reviewOf(verdict).marks);
      }
      // It lives as long as its one lease: a kept one, until it is handed in or let go.
      const expires = o.kept ? KEPT_UNTIL : o.now + (kind.lease_seconds as number) * 1000;
      const made = this.s.insertStanding.run(o.task, o.type, o.workflow, o.runId, o.path, JSON.stringify(o.show ?? null), o.now, expires).changes;
      if (Number(made) !== 1) return undefined;
      const pay = opt<number>(kind.pay_msat);
      const stamp = pay !== undefined && pay > 0 ? pay : null;
      if (o.kept) {
        this.s.insertKept.run(o.lease, o.task, o.worker, o.type, o.now, expires, stamp, o.from ?? null, o.answer === undefined ? null : JSON.stringify(o.answer), files?.length ? JSON.stringify(files) : null);
      } else this.s.insertLease.run(o.lease, o.task, o.worker, o.type, o.now, expires, stamp);
      return leaseOf(this.s.lease.get(o.lease) as Row);
    });
  }

  async keep(o: Parameters<TaskStore["keep"]>[0]): Promise<KeepResult | undefined> {
    return this.db.tx(() => {
      const row = this.s.lease.get(o.lease) as Row | undefined;
      const l = row && leaseOf(row);
      if (!l || l.worker !== o.worker || !l.kept || l.status !== "open" || l.expires <= o.now) return undefined;
      const kept = keptFiles(l.attachments ?? [], o);
      if (kept.full) return { lease: l, unlisted: (o.add ?? []).map(({ at: _at, ...f }) => f), full: true as const };
      const answer = o.answer !== undefined ? o.answer : l.answer;
      const changed = this.s.keep.run(answer === undefined ? null : JSON.stringify(answer), kept.files.length ? JSON.stringify(kept.files) : null, o.lease, o.worker, o.now).changes;
      if (Number(changed) !== 1) return undefined;
      return { lease: leaseOf(this.s.lease.get(o.lease) as Row), unlisted: kept.unlisted };
    }, true);
  }

  async keptBy(worker: string, o: { types?: string[]; limit: number; empty?: boolean }): Promise<Lease[]> {
    return (this.s.keptBy.all(worker, o.types ? JSON.stringify(o.types) : null, Math.max(0, Math.floor(o.limit)), o.empty ? 1 : null) as Row[]).map(leaseOf);
  }

  async keptFrom(from: string): Promise<Lease | undefined> {
    const row = this.s.keptFrom.get(from) as Row | undefined;
    return row ? leaseOf(row) : undefined;
  }

  async launched(task: string, at: number): Promise<void> {
    this.db.tx(() => this.s.launched.run(at, task));
  }

  async unlaunched(limit: number): Promise<TaskRecord[]> {
    return (this.s.unlaunched.all(Math.max(0, Math.floor(limit))) as Row[]).map(taskOf);
  }

  async reply(task: string, o: { reply?: TaskReply; group?: string }): Promise<boolean> {
    return this.db.tx(() => Number(this.s.reply.run(o.reply ? JSON.stringify(o.reply) : null, o.group ?? null, task).changes) === 1);
  }

  async groups(q: TaskGroupQuery = {}): Promise<TaskGroup[]> {
    // One row a task and answer (of `worker`'s alone, when asked), with the
    // answer's verdict; folded by type and group, then each group's newest
    // status change (`rowid`: the order they were added).
    const args: Array<string | number> = [];
    const whose = q.worker ? "and l.worker = ?" : "";
    if (q.worker) args.push(q.worker);
    const types = q.types ? "and t.type in (select value from json_each(?))" : "";
    if (q.types) args.push(JSON.stringify(q.types));
    const named = q.group !== undefined ? "and t.group_key = ?" : "";
    if (q.group !== undefined) args.push(q.group);
    const status = q.status ? "where coalesce(s.status, 'open') = ?" : "";
    if (q.status) args.push(q.status);
    const sql = `select g.*, s.status as status, s.at as status_at, s.by as status_by, s.why as why from (
        select t.type as type, t.group_key as grp, count(distinct t.id) as tasks, count(l.id) as answers,
          coalesce(sum(r.verdict = 'ok'), 0) as ok, coalesce(sum(r.verdict = 'rejected'), 0) as rejected,
          json_group_array(distinct l.worker) filter (where l.worker is not null) as workers,
          min(t.created) as first, max(coalesce(t.settled_at, t.created)) as last, max(t.seq) as seq
        from tasks t
        ${q.worker ? "join" : "left join"} leases l on l.task = t.id and l.status = 'submitted' ${whose}
        left join reviews r on r.task = l.task and r.worker = l.worker
        where t.group_key is not null and t.test is null ${types} ${named}
        group by t.type, t.group_key
      ) g
      left join task_group_status s on s.rowid = (select max(rowid) from task_group_status where type = g.type and group_key = g.grp)
      ${status}
      order by g.seq desc limit ?`;
    return (this.db.prepare(sql).all(...args, pageLimit(q.limit)) as Row[]).map((r) => {
      const answers = Number(r.answers);
      const ok = Number(r.ok);
      const rejected = Number(r.rejected);
      const at = opt<number>(r.status_at);
      const by = opt<string>(r.status_by);
      const why = opt<string>(r.why);
      return {
        group: r.grp as string,
        type: r.type as string,
        tasks: Number(r.tasks),
        answers,
        ok,
        rejected,
        unreviewed: answers - ok - rejected,
        workers: JSON.parse(r.workers as string) as string[],
        first: Number(r.first),
        last: Number(r.last),
        status: (opt<string>(r.status) ?? "open") as TaskGroup["status"],
        ...(at !== undefined ? { statusAt: Number(at) } : {}),
        ...(by !== undefined ? { statusBy: by } : {}),
        ...(why !== undefined ? { why } : {}),
      };
    });
  }

  async setGroupStatus(c: Omit<GroupStatusRecord, "id">): Promise<number> {
    return this.db.tx(() => Number(this.s.setGroupStatus.run(c.type, c.group, c.status, c.why ?? null, c.by ?? null, c.at, c.launchedAt ?? null).lastInsertRowid));
  }

  async groupSubmitLaunched(id: number, at: number): Promise<void> {
    this.db.tx(() => this.s.groupSubmitLaunched.run(at, id));
  }

  async unlaunchedGroupSubmits(limit: number): Promise<GroupStatusRecord[]> {
    return (this.s.unlaunchedGroupSubmits.all(Math.max(0, Math.floor(limit))) as Row[]).map((r) => {
      const why = opt<string>(r.why);
      const by = opt<string>(r.by);
      return {
        id: Number(r.id),
        type: r.type as string,
        group: r.group_key as string,
        status: r.status as GroupStatus,
        ...(why !== undefined ? { why } : {}),
        ...(by !== undefined ? { by } : {}),
        at: Number(r.at),
      };
    });
  }

  async putTest(t: NewTest): Promise<TestRecord> {
    return this.db.tx(() => {
      this.s.insertTest.run(
        t.id,
        t.type,
        t.kind ?? "check",
        JSON.stringify(t.show ?? null),
        JSON.stringify(t.files),
        JSON.stringify(t.expected ?? null),
        localTextToSql(t.explain),
        t.grade === undefined ? null : JSON.stringify(t.grade),
        t.fromTask ?? null,
        t.fromWorker ?? null,
        t.ready ? 1 : 0,
        t.created,
        t.createdBy ?? null,
      );
      return testOf(this.s.test.get(t.id) as Row);
    });
  }

  async test(id: string): Promise<TestRecord | undefined> {
    const row = this.s.test.get(id) as Row | undefined;
    return row ? testOf(row) : undefined;
  }

  async tests(q: { type?: string; retired?: boolean; kind?: TestKind } = {}): Promise<TestRecord[]> {
    const where: string[] = [];
    const args: string[] = [];
    if (q.type) {
      where.push("type = ?");
      args.push(q.type);
    }
    if (q.retired !== undefined) where.push(q.retired ? "retired is not null" : "retired is null");
    if (q.kind) {
      where.push("kind = ?");
      args.push(q.kind);
    }
    const sql = `select * from tests ${where.length ? `where ${where.join(" and ")}` : ""} order by rowid`;
    return (this.db.prepare(sql).all(...args) as Row[]).map(testOf);
  }

  async editTest(id: string, change: TestChange): Promise<"edited" | "missing" | "in_use"> {
    return this.db.tx(() => {
      const row = this.s.test.get(id) as Row | undefined;
      if (!row) return "missing";
      const kind = change.kind ?? ((opt<TestKind>(row.kind)) ?? "check");
      const explain = change.explain === null ? null : change.explain === undefined ? (row.explain as string | null) : localTextToSql(change.explain);
      const grade = change.grade === null ? null : change.grade === undefined ? (row.grade as string | null) : JSON.stringify(change.grade);
      const changed = this.s.editTest.run(
        kind,
        change.show === undefined ? (row.show as string) : JSON.stringify(change.show),
        change.expected === undefined ? (row.expected as string) : JSON.stringify(change.expected),
        explain,
        grade,
        id,
      ).changes;
      return Number(changed) === 1 ? "edited" : "in_use";
    });
  }

  async readyTest(id: string): Promise<boolean> {
    return this.db.tx(() => Number(this.s.readyTest.run(id).changes) === 1);
  }

  async retireTest(id: string, by: string | undefined, at: number): Promise<TestRecord | undefined> {
    return this.db.tx(() => {
      this.s.retireTest.run(at, by ?? null, id);
      const row = this.s.test.get(id) as Row | undefined;
      return row ? testOf(row) : undefined;
    });
  }

  async retireTestsOf(type: string, by: string | undefined, at: number): Promise<number> {
    return this.db.tx(() => Number(this.s.retireTestsOf.run(at, by ?? null, type).changes));
  }

  async readyTests(type: string, kind: TestKind = "check"): Promise<number> {
    return (this.s.readyTests.get(type, kind) as Row).n as number;
  }

  async testCounts(ids: string[]): Promise<Record<string, TestCounts>> {
    const out: Record<string, TestCounts> = {};
    for (const id of ids) out[id] = { passed: 0, failed: 0, errors: 0 };
    if (!ids.length) return out;
    for (const r of this.s.testCounts.all(JSON.stringify(ids)) as Row[]) {
      out[r.test as string] = { passed: Number(r.passed ?? 0), failed: Number(r.failed ?? 0), errors: Number(r.errors ?? 0) };
    }
    return out;
  }

  async testInstances(id: string): Promise<TestInstance[]> {
    return (this.s.testInstances.all(id) as Row[]).map((r) => {
      const t = taskOf(r);
      const note = opt<string>(r.grade_note);
      const lease = opt<string>(r.lease_id);
      return {
        task: t.id,
        ...(lease !== undefined ? { lease } : {}),
        worker: t.servedTo!,
        status: t.status,
        served: t.created,
        ...(t.status === "settled" ? { answer: t.answer, answeredAt: t.settledAt! } : {}),
        ...(t.grade ? { grade: t.grade, gradedAt: t.gradedAt! } : {}),
        ...(note !== undefined ? { note } : {}),
      };
    });
  }

  async gradeNotes(taskIds: string[]): Promise<Record<string, string>> {
    if (!taskIds.length) return {};
    const out: Record<string, string> = {};
    for (const r of this.s.gradeNotes.all(JSON.stringify(taskIds)) as Row[]) {
      const note = opt<string>(r.grade_note);
      if (note !== undefined) out[r.id as string] = note;
    }
    return out;
  }

  async grade(o: { task: string; grade: GradeResult; note: string; at: number }): Promise<boolean> {
    return this.db.tx(() => Number(this.s.grade.run(o.grade, o.at, o.note.slice(0, GRADE_NOTE_MAX), o.task).changes) === 1);
  }

  async ungraded(limit: number): Promise<TaskRecord[]> {
    return (this.s.ungraded.all(Math.max(0, Math.floor(limit))) as Row[]).map(taskOf);
  }

  async standings(q: StandingQuery[]): Promise<StandingRow[]> {
    if (!q.length) return [];
    const arg = JSON.stringify(q);
    const key = (w: unknown, t: unknown) => `${w}\0${t}`;
    const graded = new Map((this.s.standingGraded.all(arg) as Row[]).map((r) => [key(r.worker, r.type), r]));
    const other = new Map((this.s.standingOther.all(arg) as Row[]).map((r) => [key(r.worker, r.type), r]));
    const real = new Map((this.s.standingReal.all(arg) as Row[]).map((r) => [key(r.worker, r.type), r]));
    const practiced = new Map((this.s.standingPracticed.all(arg) as Row[]).map((r) => [key(r.worker, r.type), r]));
    return q.map((p) => {
      const k = key(p.worker, p.type);
      const g = graded.get(k);
      const o = other.get(k);
      return {
        worker: p.worker,
        type: p.type,
        graded: Number(g?.graded ?? 0),
        passed: Number(g?.passed ?? 0),
        rejected: Number(g?.rejected ?? 0),
        gradedAll: Number(g?.graded_all ?? 0),
        errors: Number(o?.errors ?? 0),
        pending: Number(o?.pending ?? 0),
        real: Number(real.get(k)?.real ?? 0),
        practiced: Number(practiced.get(k)?.practiced ?? 0),
      };
    });
  }

  async putReview(r: ReviewRecord): Promise<ReviewRecord | undefined> {
    return this.db.tx(() => {
      if (this.s.fixOfAnswer.get(r.task, r.worker)) return undefined;
      this.s.putReview.run(r.task, r.worker, r.verdict, r.why ?? null, r.marks?.length ? JSON.stringify(r.marks) : null, r.by ?? null, r.at);
      return reviewOf(this.s.reviewOf.get(r.task, r.worker) as Row);
    }, true);
  }

  async reviewsOf(taskIds: string[]): Promise<ReviewRecord[]> {
    if (!taskIds.length) return [];
    return (this.s.reviewsOf.all(JSON.stringify(taskIds)) as Row[]).map(reviewOf);
  }

  async skills(): Promise<SkillRecord[]> {
    return (this.s.skills.all() as Row[]).map(skillOf);
  }

  async skill(slug: string): Promise<SkillRecord | undefined> {
    const row = this.s.skill.get(slug) as Row | undefined;
    return row ? skillOf(row) : undefined;
  }

  async putSkill(s: SkillRecord): Promise<SkillRecord> {
    return this.db.tx(() => {
      this.s.putSkill.run(
        s.slug,
        s.owner ?? null,
        JSON.stringify(s.title),
        s.description !== undefined ? JSON.stringify(s.description) : null,
        s.tutorial !== undefined ? JSON.stringify(s.tutorial) : null,
        s.tutorialVersion,
        s.requiredVersion,
        s.enabled ? 1 : 0,
        s.changedAt,
        s.changedBy ?? null,
      );
      return skillOf(this.s.skill.get(s.slug) as Row);
    });
  }

  async deleteSkill(slug: string): Promise<boolean> {
    return this.db.tx(() => {
      if (!this.s.skill.get(slug)) return false;
      this.s.deleteProgressBySkill.run(slug);
      this.s.deleteTaskTypeSkillsBySkill.run(slug);
      this.s.deleteSkill.run(slug);
      return true;
    });
  }

  async taskTypeSkills(taskType?: string): Promise<TaskTypeSkillLink[]> {
    const rows = (taskType !== undefined ? this.s.taskTypeSkillsOf.all(taskType) : this.s.taskTypeSkillsAll.all()) as Row[];
    return rows.map(taskTypeSkillOf);
  }

  async setTaskTypeSkills(taskType: string, skills: string[], by: string | undefined, at: number): Promise<TaskTypeSkillLink[]> {
    return this.db.tx(() => {
      this.s.deleteTaskTypeSkillsByType.run(taskType);
      for (let i = 0; i < skills.length; i++) {
        this.s.insertTaskTypeSkill.run(taskType, skills[i], i, at, by ?? null);
      }
      return (this.s.taskTypeSkillsOf.all(taskType) as Row[]).map(taskTypeSkillOf);
    });
  }

  async workerSkillProgress(actor: string, skills?: string[]): Promise<WorkerSkillProgress[]> {
    if (skills) {
      if (!skills.length) return [];
      return (this.s.progressOfActorSkills.all(actor, JSON.stringify(skills)) as Row[]).map(workerSkillProgressOf);
    }
    return (this.s.progressOfActor.all(actor) as Row[]).map(workerSkillProgressOf);
  }

  async putWorkerSkillProgress(p: WorkerSkillProgress): Promise<WorkerSkillProgress> {
    return this.db.tx(() => {
      this.s.putProgress.run(p.actor, p.skill, p.tutorialVersion, p.completedAt, p.completedVia);
      return workerSkillProgressOf(this.s.progressRow.get(p.actor, p.skill) as Row);
    });
  }

  async skillCompletionCounts(): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const r of this.s.skillCompletionCounts.all() as Row[]) {
      out[r.skill as string] = Number(r.n);
    }
    return out;
  }

  /** Inside a transaction: an open instance (§7.1) or standing task (§5.7)
   *  whose lease is no longer live closes as `expired`, its open lease with
   *  it. Never heard by `onSettle`: no run waits on either. */
  private closeInstances(now: number): void {
    for (const r of this.s.deadInstances.all(now) as Row[]) {
      this.s.close.run("expired", now, r.id as string);
      this.s.closeLeases.run(now, "task expired", r.id as string);
    }
  }

  /** Inside a transaction: a task leaves `open`, its open leases expire. */
  private close(r: Row, status: "expired" | "cancelled", now: number): TaskSettled {
    this.s.close.run(status, now, r.id as string);
    this.s.closeLeases.run(now, `task ${status}`, r.id as string);
    return { id: r.id as string, type: r.type as string, workflow: r.workflow as string, runId: r.run_id as string, path: r.path as string, status };
  }
}

class Unsettled extends Error {}

function localTextToSql(v: LocalText | undefined): string | null {
  return v === undefined ? null : typeof v === "string" ? v : JSON.stringify(v);
}

function localTextOf(raw: unknown): LocalText | undefined {
  const s = opt<string>(raw);
  if (s === undefined) return undefined;
  if (s.startsWith("{")) {
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, string>;
    } catch {
      // plain text starting with "{"
    }
  }
  return s;
}

function typeOf(r: Row): TaskType {
  const t: TaskType = {
    name: r.name as string,
    app: r.app as string,
    answer: JSON.parse(r.answer as string) as AnswerSchema,
    leaseSeconds: r.lease_seconds as number,
    withinHours: r.within_hours as number,
    enabled: r.enabled === 1,
    open: !opt<number>(r.invite_only),
    holdHours: opt<number>(r.hold_hours) ?? DEFAULT_HOLD_HOURS,
    changedAt: r.changed_at as number,
  };
  const pay = opt<number>(r.pay_msat);
  if (pay !== undefined && pay > 0) t.paySats = pay / 1000;
  const payUnit = localTextOf(r.pay_unit);
  if (payUnit !== undefined) t.payUnit = payUnit;
  const tests = opt<string>(r.tests);
  if (tests !== undefined) t.tests = { ...DEFAULT_TEST_RULES, ...(JSON.parse(tests) as Partial<TestRules>) };
  const copies = opt<string>(r.copies);
  if (copies !== undefined) t.copies = JSON.parse(copies) as CopiesRule;
  const attachments = opt<string>(r.attachments);
  if (attachments !== undefined) t.attachments = JSON.parse(attachments) as AttachmentRule;
  const standing = opt<string>(r.standing);
  if (standing !== undefined) t.standing = JSON.parse(standing) as StandingRule;
  const round = opt<string>(r.round_rule);
  if (round !== undefined) t.round = JSON.parse(round) as RoundRule;
  const onGroupSubmit = opt<string>(r.on_group_submit);
  if (onGroupSubmit !== undefined) t.onGroupSubmit = JSON.parse(onGroupSubmit) as OnGroupSubmitRule;
  const check = opt<string>(r.check_rule);
  if (check !== undefined) t.check = JSON.parse(check) as CheckRule;
  if (opt<string>(r.pay_on) === "ok") t.payOn = "ok";
  if (opt<number>(r.starter)) t.starter = true;
  if (opt<number>(r.retake)) t.retake = true;
  if (opt<number>(r.pick)) t.pick = true;
  if (opt<number>(r.keep)) t.keep = true;
  if (opt<string>(r.pay_per) === "file") t.payPer = "file";
  const title = localTextOf(r.title);
  if (title !== undefined) t.title = title;
  const intro = localTextOf(r.intro);
  if (intro !== undefined) t.intro = intro;
  const limits = opt<string>(r.limits);
  if (limits !== undefined) t.limits = JSON.parse(limits) as LimitRule;
  const by = opt<string>(r.changed_by);
  if (by !== undefined) t.changedBy = by;
  const owner = opt<string>(r.owner);
  if (owner !== undefined) t.owner = owner;
  return t;
}

function taskOf(r: Row): TaskRecord {
  const t: TaskRecord = {
    id: r.id as string,
    seq: r.seq as number,
    type: r.type as string,
    workflow: r.workflow as string,
    runId: r.run_id as string,
    path: r.path as string,
    show: JSON.parse(r.show as string),
    files: JSON.parse(r.files as string) as string[],
    root: r.root as TaskRecord["root"],
    status: r.status as TaskStatus,
    created: r.created as number,
    due: r.due as number,
    copies: (r.copies as number | undefined) ?? 1,
  };
  const job = opt<string>(r.job);
  if (job !== undefined) t.job = job;
  const payer = opt<string>(r.payer);
  if (payer !== undefined) t.payer = payer;
  const settledAt = opt<number>(r.settled_at);
  if (settledAt !== undefined) t.settledAt = settledAt;
  const answer = opt<string>(r.answer);
  if (answer !== undefined) t.answer = JSON.parse(answer);
  const by = opt<string>(r.by);
  if (by !== undefined) t.by = by;
  const test = opt<string>(r.test);
  if (test !== undefined) t.test = test;
  const servedTo = opt<string>(r.served_to);
  if (servedTo !== undefined) t.servedTo = servedTo;
  const grade = opt<GradeResult>(r.grade);
  if (grade !== undefined) t.grade = grade;
  const gradedAt = opt<number>(r.graded_at);
  if (gradedAt !== undefined) t.gradedAt = gradedAt;
  if (opt<number>(r.standing) === 1) t.standing = true;
  const launchedAt = opt<number>(r.launched_at);
  if (launchedAt !== undefined) t.launchedAt = launchedAt;
  const reply = opt<string>(r.reply);
  if (reply !== undefined) t.reply = JSON.parse(reply) as TaskReply;
  const group = opt<string>(r.group_key);
  if (group !== undefined) t.group = group;
  return t;
}

function testOf(r: Row): TestRecord {
  const x: TestRecord = {
    id: r.id as string,
    type: r.type as string,
    kind: opt<TestKind>(r.kind) ?? "check",
    show: JSON.parse(r.show as string),
    files: JSON.parse(r.files as string) as string[],
    expected: JSON.parse(r.expected as string),
    ready: r.ready === 1,
    created: r.created as number,
    served: r.served as number,
  };
  const explain = localTextOf(r.explain);
  if (explain !== undefined) x.explain = explain;
  const grade = opt<string>(r.grade);
  if (grade !== undefined) x.grade = JSON.parse(grade) as GradeRule;
  const fields: Array<[string, keyof TestRecord]> = [
    ["from_task", "fromTask"],
    ["from_worker", "fromWorker"],
    ["created_by", "createdBy"],
    ["retired", "retired"],
    ["retired_by", "retiredBy"],
  ];
  for (const [col, k] of fields) {
    const v = opt(r[col]);
    if (v !== undefined) (x as unknown as Record<string, unknown>)[k] = v;
  }
  return x;
}

function reviewOf(r: Row): ReviewRecord {
  const x: ReviewRecord = { task: r.task as string, worker: r.worker as string, verdict: r.verdict as ReviewRecord["verdict"], at: r.at as number };
  const why = opt<string>(r.why);
  if (why !== undefined) x.why = why;
  const marks = opt<string>(r.marks);
  if (marks !== undefined) x.marks = JSON.parse(marks) as ReviewMark[];
  const by = opt<string>(r.by);
  if (by !== undefined) x.by = by;
  return x;
}

function leaseOf(r: Row): Lease {
  const l: Lease = {
    id: r.id as string,
    task: r.task as string,
    worker: r.worker as string,
    type: r.type as string,
    taken: r.taken as number,
    expires: r.expires as number,
    status: r.status as LeaseStatus,
  };
  const closed = opt<number>(r.closed);
  if (closed !== undefined) l.closed = closed;
  const reason = opt<string>(r.reason);
  if (reason !== undefined) l.reason = reason;
  const pay = opt<number>(r.pay_msat);
  if (pay !== undefined && pay > 0) l.payMsat = pay;
  const booked = opt<number>(r.booked_at);
  if (booked !== undefined) l.bookedAt = booked;
  const answer = opt<string>(r.answer);
  if (answer !== undefined) l.answer = JSON.parse(answer);
  const agrees = opt<number>(r.agrees);
  if (agrees !== undefined) l.agrees = agrees === 1;
  const attachments = opt<string>(r.attachments);
  if (attachments !== undefined) l.attachments = JSON.parse(attachments) as RunAttachment[];
  if (opt<number>(r.kept)) l.kept = true;
  const from = opt<string>(r.from_lease);
  if (from !== undefined) l.from = from;
  return l;
}

function skillOf(r: Row): SkillRecord {
  const s: SkillRecord = {
    slug: r.slug as string,
    title: JSON.parse(r.title as string) as LocalText,
    tutorialVersion: r.tutorial_version as number,
    requiredVersion: r.required_version as number,
    enabled: (r.enabled as number) === 1,
    changedAt: r.changed_at as number,
  };
  const owner = opt<string>(r.owner);
  if (owner !== undefined) s.owner = owner;
  const description = opt<string>(r.description);
  if (description !== undefined) s.description = JSON.parse(description) as LocalText;
  const tutorial = opt<string>(r.tutorial);
  if (tutorial !== undefined) s.tutorial = JSON.parse(tutorial) as SkillTutorial;
  const changedBy = opt<string>(r.changed_by);
  if (changedBy !== undefined) s.changedBy = changedBy;
  return s;
}

function taskTypeSkillOf(r: Row): TaskTypeSkillLink {
  const link: TaskTypeSkillLink = {
    taskType: r.task_type as string,
    skill: r.skill as string,
    sortOrder: r.sort_order as number,
    changedAt: r.changed_at as number,
  };
  const changedBy = opt<string>(r.changed_by);
  if (changedBy !== undefined) link.changedBy = changedBy;
  return link;
}

function workerSkillProgressOf(r: Row): WorkerSkillProgress {
  return {
    actor: r.actor as string,
    skill: r.skill as string,
    tutorialVersion: r.tutorial_version as number,
    completedAt: r.completed_at as number,
    completedVia: r.completed_via as SkillCompletedVia,
  };
}

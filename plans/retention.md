# Retention: everything strut keeps, off the disk when it is old

> **Status (2026-11-17): proposed, one part built** (now three: §7). Evan asked for it on
> 2026-11-17: "everything should be included, artifacts, jobs, etc", in a
> simple way, and took the shape below ("Plan + reshape #705"). Ruled the
> same day: with no bucket, artifacts are not deleted (§8). The rulings it
> still needs are in §8. Built: a run's log (#693, #698
> retention; #705 the archive, whose summary fields were changed to this
> plan's shape before it merged, so nothing written needs migrating).
> plans/run-archive.md is the record of that first part: the bucket, the
> object store, the sweep's budget, restore on read. This plan is
> everything after it.
>
> **2026-12-12: a run's files, built another way than §6 planned** (§7.2;
> Evan's go the same day, after a review of scanner apps at a few hundred
> workers at once): one file at a time as it is written, not the run's
> folder as one part once the run is at rest.
>
> **2026-12-17: jobs built** (§7.3, Evan's go the same day, after finding
> that walkthroughs, written into the job's folder, never left the disk):
> as §6 planned, the folder as one part once the job is idle. §8.2 ruled.

## Why

A strut box fills its disk. One live swarm on 2026-11-15 held, under its
data folder (plans/run-archive.md):

| What | Size | What removes it before this plan |
|---|---|---|
| run artifacts (`artifacts/<runId>/`) | 51 GB | nothing: retention skips them on purpose |
| run logs (`events.jsonl`), in two workflows | 44 GB | `retain:` / `STRUT_RUN_RETENTION` (`src/retention.ts`), workflow runs only |
| job directories (`jobs/`) | 22 GB | `sweepJobs` (`src/jobs.ts`): an idle job's repositories after `STRUT_WORKDIR_TTL_DAYS`; its other files never. It runs on the next `job/dir` or kept checkout, with no timer |
| under `steps/` (the `step:` run bucket; `checks/` beside it) | 14 GB | nothing: the sweep walks workflow keys only |
| repository caches (`repos/`) | 13 GB | nothing |
| chats (`chats/`, `uploads/`) | not measured | nothing |

Each line has its own mechanism or none, and plans/run-archive.md planned
four more phases, each with its own record field, restore hooks and
setting. This plan makes them one rule.

## 1. The rule

Everything strut stores is one of two things.

- **A record** is history: it cannot be made again. It has a small
  **index** that stays on the disk for good, and **parts** that may leave.
- **A copy** can be made again: a repository cache, a working copy. It has
  no index and is never uploaded.

One sweep (the retention sweep: at boot, then hourly, with the scheduler)
applies two lines:

> **A record at rest past its window: its parts go to the bucket and
> leave the disk.** The first read of a part brings it back. The index
> stays and says where each part is.
>
> **A copy unused past its TTL is deleted.**

**With no bucket, nothing new leaves.** A workflow run's log is deleted
past its window, as it has been since #693, and every other part stays on
the disk (ruled 2026-11-17 for artifacts, §8; "no bucket, no change" was
#705's ruling of 2026-11-15). Retention is about this disk, never about
the record: with a bucket nothing is lost, and without one strut deletes
nothing it did not delete before.

## 2. The records

| Record | Index (stays) | Parts (leave; one object each) | At rest since | Held while | Deleted, never uploaded |
|---|---|---|---|---|---|
| a run, in every bucket: workflow, `step:`, `check:` | `run.json` | `log`: `events.jsonl`. `artifacts`: `artifacts/<runId>/` | `finishedAt` | running, `waiting`, `kept` | `callback.json`, `mcp.json`, `job-callback.json` (credentials) |
| a job | `jobs/<name>.json` | `files`: `jobs/<name>/` without its working copies | `usedAt` | a run holds it; it has holds (a pod) | its working copies (copies, §4) |
| a chat | `chats/<id>/meta.json` | `transcript`: `messages.jsonl`, `events.jsonl`. `uploads`: `uploads/<id>/` | its last turn | a turn is running | |

Agent sessions, conversations and the other small stores fit the same
table when they are worth it. A new kind is a row: where its index is,
what its parts are, when it came to rest, what holds it.

**One part, one object.** A run's log and its artifacts leave and come
back apart: an artifact link (an image in a chat, a deliverable) must not
pull a gigabyte log back, and a run's timeline must not pull its videos.
Inside a part, everything goes and comes back together.

### 2.1 The index answers every walk

What strut reads by itself, and any read across many records, reads the
index only. A part is read only for the one record someone asked for.
Otherwise eviction breaks the walk (no bucket) or restores the whole
archive (a bucket). #705 holds to this for logs with `localRuns`, and
lists the walkers it covers.

Known walks that read parts today, to move onto the index before their
records can leave:

- `costOf` and `spentToday` (`src/verify.ts`) read every `check:` run's
  LOG for the subject it verified (`run.start.verify.subject`) and the cost
  its steps reported (`reportedCost`). A check run's summary has to carry
  both before a `check:` run's log can leave.
- `artifactReferences` (`src/retention.ts`) reads summaries only. It stays.

## 3. The settings

| Setting | Default | Meaning |
|---|---|---|
| `retain:` on a workflow | (none) | How long that workflow's finished runs keep their parts on this disk: a window (`7d`) or a count (`{ runs: 20 }`). With no bucket, their logs only |
| `STRUT_RETENTION` | `7d` with a bucket; with none, keep everything | The window for every record nothing else names: runs of workflows with no `retain:`, `step:` and `check:` runs, idle jobs, chats. With no bucket, workflow runs' logs only |
| `STRUT_COPY_TTL` | `7d` | How long a copy unused stays: working copies, repository caches |
| `STRUT_ARCHIVE_S3_*` | off | Where parts go (plans/run-archive.md §1.1, unchanged). Set: eviction loses nothing. Unset: eviction deletes |

The first names stay readable: `STRUT_RUN_RETENTION` when
`STRUT_RETENTION` is unset (built, `fleetRetentionFromEnv`), and
`STRUT_WORKDIR_TTL_DAYS` (a number of days) when `STRUT_COPY_TTL` is unset.
A part a read restored stays one day, whatever the window (built,
`RESTORED_KEEP_MS`); that is not a setting.

The default differs with and without a bucket, and one sentence says why:
strut picks a window for you only when leaving loses nothing. A window
set with no bucket deletes a workflow run's log and nothing else.

## 4. The copies

- **Working copies** in a job's directory (`jobs/<name>/<repo>`, recorded
  on the job's record as `repos`): what `sweepJobs` removes today, by the
  job's `usedAt`. They move onto the hourly sweep with the jobs.
- **Repository caches** (`repos/<host>/<owner>/<name>.git`): by last use
  (the cache's last fetch), skipping one a working copy still points at.
- **Per-run working copies** (`<artifacts>/<runId>/<repo>`, or
  `worktrees/<runId>/`) are removed when the run ends (`git/checkout`'s
  `onRunEnd`). A leftover one, from a run that crashed, goes as a copy.

A working copy can hold an agent's uncommitted edits. Removing it after
`STRUT_WORKDIR_TTL_DAYS` is today's behavior, unchanged here.

## 5. On the index

Each record's index carries one field for all its parts, the same shape
for every kind (built for runs: `RunSummary.parts`, `PartState`,
`ArchivedPart` in `src/core.ts`):

```json
"parts": {
  "log": {
    "archive": { "key": "box-1/runs/hello/1794804622653/events.jsonl.gz", "bytes": 10400634, "size": 7812001, "at": "…" },
    "evictedAt": "…",
    "restoredAt": "…"
  },
  "artifacts": { … }
}
```

- `archive`: the bucket holds the part, `bytes` long when it was uploaded,
  as a `size`-byte object.
- `evictedAt`: the part is not on this disk. With `archive` it is in the
  bucket; without it, it is gone.
- `restoredAt`: a read brought it back then; the sweep leaves it a day.
- No entry: on this disk, never uploaded.

A summary an older strut wrote (`logEvicted: true` + `evictedAt`, #693)
reads as `parts.log.evictedAt` (built, `upgradeSummary`).

Bucket keys: `<prefix>/<kind>/<group>/<id>/<part>`:
`runs/<workflow>/<runId>/events.jsonl.gz` (built),
`runs/<workflow>/<runId>/artifacts.tar.gz`, `jobs/<name>/files.tar.gz`,
`chats/<id>/transcript.tar.gz`.

## 6. How a part leaves and comes back

- **A file part** (a log) is gzipped and streamed into a multipart upload,
  checked by size both ways. Built (plans/run-archive.md §1.2, §1.3).
- **A directory part** (artifacts, a job's files, a chat's uploads) is a
  gzipped tar. `src/tar.ts` builds archives in memory from buffers,
  regular files only, so it cannot carry a multi-GB directory, symlinks or
  executable bits. The system `tar` through the shell service can, and
  streams into the same upload: no new dependency. Extraction refuses a
  path that leaves the part's directory. Above about 48 GiB compressed an
  upload needs a larger part size than the default.
- **Listing without restoring.** When a directory part is uploaded, its
  file list (paths, sizes) stays on the index, so `GET /artifacts/:runId`
  and a job's file list answer without a download.
- **A job run's files are the job's.** A run launched under a job writes
  into the job's directory, not its own artifacts: they leave with the
  job's `files`.
- **Restore on read**, part by part. Each part's readers call one
  `ensureLocal(record, part)` before they touch it, one restore at a time
  per part:
  - `log`: built (`FileRunStore.ensureLog`).
  - `artifacts`: `ctx.services.artifacts` (`read`, `list`, and `dir`,
    which hands out a path, so it restores before it answers),
    `GET /artifacts/:runId[/path]`, deliverables (`artifactRefs`).
  - a job's `files`: `job/dir`, `job/get`, the job file route.
  - a chat: its transcript read, its uploads route.
- **References.** Retention skips a run whose artifacts another run's
  summary names (`artifactReferences`), and today that holds the run's
  log too. Artifacts themselves leave only to a bucket, where the reader
  restores them, so no link to them can break and the skip is not needed
  for them.
- **A record that changes after it was uploaded** (a resumed run, a job
  used again) is uploaded again over the same key, as the log is today:
  the record lives on the index, a run's resume drops it with the
  summary, and a job's `usedAt` moving past `archive.at` is the same
  signal.

## 7. Order of work

By what each frees, each a kind or a part added to the one sweep:

1. **A run's log.** Built (#693, #698, #705).
2. **A run's artifacts (51 GB)**: built 2026-12-12 (`src/artifacts-archive.ts`,
   docs/engine.md "Artifacts"), not as planned in §6. A run that waits for
   days filled the disk before it was ever at rest: a scan is one run,
   parked while its workers send pages, about 20 GB an hour at 300 people.
   So each file a step writes is uploaded by a sweep every 10 minutes and
   leaves the disk an hour after it was written while its run is not
   running (parked or finished), with a per-run index beside the folders,
   no tar and no `parts.artifacts` on the summary. `read` takes a file from
   the bucket without putting it back, `list` names it, `dir` (a program's
   folder) brings the run's files back until the run stops running. Only
   what `write` wrote leaves, and only with a bucket (§8.1 holds).
3. **Jobs (22 GB)**: built 2026-12-17 (`src/jobs.ts` `archiveIdleJobs` /
   `openJobFiles`, `src/job-archive.ts`, docs/jobs.md "A job's files in the
   archive"), the `files` part as §6 planned: the folder without its working
   copies as one gzipped tar, by the system `tar` streamed through the
   shell's `startLocal`, once the job is unused past the fleet window (§8.2)
   and no run holds it. Unlike §6: the runner opens the job's files for
   every run under the job (a resume and a check of it too), which covers
   the job's own steps (`job/dir`, `git/checkout`, a walkthrough's frames)
   at one seam; the listing kept beside the record is paths only
   (`jobs/.archived/<id>`); the sweep reads only the jobs marked in
   `jobs/.local/`; every upload is whole (no change test); a job opened in
   this process stays a day, as one brought back does, so a read or write
   after its open never races the sweep; while the files are away the
   folder holds `ARCHIVED.md`, a line naming the tools that bring them
   back, for an agent that reads the folder with its own tools. `job/get` and the app and journey
   steps that name another job's folder open it too. Not brought back at a
   turn's start: the read-only mounts of other jobs' folders a
   conversation's sandbox gets (container mode), which would restore every
   job a conversation started at each turn; a `job/get` in the turn fills
   the mount. Left for its own change: `sweepJobs` onto the
   hourly sweep and `STRUT_COPY_TTL` (§8.3 is still open).
4. **`step:` and `check:` runs (14 GB)**: the sweep walks every run key,
   after check run summaries carry their subject and reported cost
   (§2.1). Bucket keys for these keys (`step:clip/compute-times`) need a
   mapping without the colon.
5. **Repository caches (13 GB)**: copies, by last fetch.
6. **Chats**: the `chat` kind, once measured.

## 8. Rulings

Ruled by Evan, 2026-11-17:

1. **With no bucket, artifacts are not deleted.** Asked: should a window
   with no bucket delete a run's artifacts as well as its log ("No, only
   with a bucket"). Read here as §1's rule for every part this plan adds:
   with no bucket a job's files, a chat's parts and the `step:` / `check:`
   runs stay too, and only a workflow run's log is deleted, as before.

Ruled by Evan, 2026-12-17:

2. **The window for jobs: the fleet window.** A conversation
   may come back to a job months later; with a bucket the first open
   restores its files, so a job needs no window of its own. A count
   (`STRUT_RETENTION=runs:20`) is not a window: jobs then use 7 days.

To rule:

3. **`STRUT_COPY_TTL`**: the name, and that it replaces
   `STRUT_WORKDIR_TTL_DAYS`.
4. **From #705, still open**: whether a public visitor's read of one
   archived run restores it, and whether a job view (up to 100 runs) and
   a conversation page (20 to 100 turns) should restore, as they do now.

## Not planned

- A window per kind beyond `retain:`. One fleet window, one per workflow.
- Expiring an index. An index is small and is the record that the rest
  existed; deleting a workflow or a job is what removes it.
- Expiring the bucket. That is a lifecycle rule the deployer sets
  (plans/run-archive.md §1.5).
- Another protocol than S3 (plans/run-archive.md, "Decided").
- A status page (how much is archived, how much waits). The sweep's log
  lines are the report.
- A bulk restore, or a cap on restores. A day's keep is the only bound on
  what reads bring back.

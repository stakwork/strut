import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { errorText } from "../../../run-archive.js";
import { jobRoot, openJobFiles, type JobsCapability } from "../../../jobs.js";
import { readAbout } from "../about/_shared.js";
import { onJobsServer, requireJobIndex } from "./_shared.js";

/**
 * One job read back (plans/job-index.md §5): `GET /jobs/:id`'s view plus
 * `dir`, the job's directory on this host — every artifact `path` and
 * every entry of `files` is relative to it, so a turn can open one with
 * the tools it has (`job/read`, or `cat`). Reading another job's files is
 * the API key's trust domain, as `GET /jobs/:id/files` is; writing into
 * another job's directory stays impossible — `job/dir` hands out this
 * run's only.
 */
export default defineStep({
  type: "job/get",
  description:
    `One job, read back: its runs ({ workflow, runId, status, at, parentRunId?, durationMs?, error? }, newest first — a run with a parentRunId is one a turn launched, not a turn), ` +
    `its threads (sessions: [{ id, turns, updatedAt, busy? }] — a thread's id is what an agent step's \`session\` takes to CONTINUE it; busy = mid-turn now), ` +
    `its holds (each with a \`url\` when what it holds has an address) and \`urls\` — the first hold of each kind that has one, then each hold's named links, { pod: "https://…", admin: "https://…" } — its repos and files, \`dir\` (its directory on this host; files and artifact paths are relative to it; \`filesError\` when its files could not be brought back from the archive), ` +
    `\`artifacts\`: the job's CURRENT deliverables, the latest version of each — { id, kind, title, summary?, url, path?, runId } (\`path\` is what job/read takes; one tagged \`peer\` is on that server, in its \`job\` there — job/read cannot open it) — and \`text\`, the job's latest reply. ` +
    `\`claims\` (where claims are kept here): what the job must deliver, each claim with its status — supported | refuted | stale (verified on an earlier turn) | unknown (never verified) — its latest evidence (content, \`about\` = the turn, \`locator\` = a screenshot's url) and its checks; refuted or unknown means the work is not done. ` +
    `A run of a sealed workflow shows its status and nothing more. ` +
    `\`about\`: the graph nodes the job is linked to, each { node, type, name, status?, why?, by, at, open } — \`open\` opens it in the app that shows it. ` +
    `With \`threads: true\`, also \`threads\`: the job's agent threads — every agent execution grouped by session, each turn with its run, tool-call count, tokens and cost, and what it spawned (sub-agents, child runs, peer runs) — the job's execution as a tree. ` +
    `With \`concepts: true\` (or the threads), each run's \`concepts\`: the Concepts it read or was given — { ref_id, name, peer?, uses, at }, in the order first read — and, once it settled, \`details\`: its model, effort, time, tokens, cost and calls per tool.`,
  input: z.object({
    job: z.string().describe("The job id, from job/list."),
    threads: z.boolean().default(false).describe("Also fold the job's agent threads (turns with tokens and cost, what each spawned). Off by default: the runs and deliverables are usually enough."),
    concepts: z.boolean().default(false).describe("Also list each run's Concepts (what it read or was given) and a settled run's details, read off its log. Off by default."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const there = await onJobsServer(ctx, "job/get", cfg.job, cfg);
    if (there) {
      // `dir` is a folder of that server's: nothing here opens it.
      const { dir: _dir, ...view } = there.output as Record<string, unknown>;
      return view;
    }
    const view = await requireJobIndex(ctx.services).get(cfg.job, { threads: cfg.threads, concepts: cfg.concepts });
    if (!view) throw new Error(`No job "${cfg.job}"`);
    const dataDir = (ctx.services as Partial<StrutCapabilities> | undefined)?.dataDir ?? join(tmpdir(), "strut");
    const dir = jobRoot(dataDir, cfg.job);
    // `dir` is handed out to be read: files the archive bucket took are
    // brought back first (src/jobs.ts). One that cannot come back leaves the
    // rest of the view, and says why the folder is empty.
    const filesError = await openJobFiles(dir).then(
      () => undefined,
      (err: unknown) => errorText(err),
    );
    // The job's claims (plans/job-claims.md §6): the agent reads its contract
    // in a tool result at the start of a turn — the forcing function.
    const ledger = (ctx.services as { jobs?: JobsCapability } | undefined)?.jobs?.claims;
    const claims = ledger ? await ledger(cfg.job) : null;
    const about = await readAbout(ctx, view.about);
    const { about: _links, ...rest } = view;
    return { ...rest, ...(about.length ? { about } : {}), dir, ...(filesError ? { filesError } : {}), ...(claims ? { claims } : {}) };
  },
});

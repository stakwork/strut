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
    `Read one job: its runs, threads (a thread's \`id\` is the \`session\` that continues it), holds and \`urls\`, files, current \`artifacts\` (\`path\` is what job/read takes; one tagged \`peer\` is on that server, out of job/read's reach), ` +
    `latest reply \`text\`, and \`claims\`: what it must deliver, each supported, refuted, stale or unknown. A refuted or unknown claim means the work is not done.`,
  input: z.object({
    job: z.string().describe("job id, from job/list"),
    threads: z.boolean().default(false).describe("also each agent thread's turns, tokens, cost and what they spawned"),
    concepts: z.boolean().default(false).describe("also each run's Concepts and a settled run's model, tokens and cost"),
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

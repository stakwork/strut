/**
 * The REPORT of a journeys run (plans/app-journeys.md "How failures reach
 * the person"): what the `journeys` workflow hands Jamie and the person —
 * `journeys-report/index.html` and `report.json`, in the job's directory
 * (or the run's artifacts): a line per journey with pass or fail and its
 * cost, its walkthrough's frames, and for each failure the step that
 * failed, what was expected and seen, and the two choices. Its head says
 * what ran — apps, or what a web run was called, each repository at its
 * commit — and a flaky journey (failed, then passed played again) has a
 * line and a count of its own.
 */
import type { ShotSink } from "../browser/shot.js";
import type { WalkthroughManifest } from "../browser/walkthrough.js";
import { jobFileUrl } from "../artifact-refs.js";
import { pathInside } from "../links.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { JourneyResult, JourneysRun } from "./result.js";

export const REPORT_DIR = "journeys-report";

/** One journey's line: its result, with its app and its frames. */
export type ReportLine = JourneyResult & { app: string; frames: Array<{ caption: string; url: string; failed?: string }> };

export interface JourneysReport {
  mode: "free" | "full";
  /** What ran: each app, or what a web run was called, with its repositories' commits. */
  ran: Array<{ what: string; target: "app" | "web"; commits?: Record<string, string> }>;
  passed: number;
  failed: number;
  /** Failed, then passed when played again: never counted as passed. */
  flaky: number;
  cost: number;
  /** Where the page is: `journeys-report/index.html`, as a path in the job's directory. */
  report: string;
  /** Its served link. */
  url: string;
  results: ReportLine[];
}

/** Count, read each walkthrough's frames, and write the page and its data. */
export async function writeJourneysReport(sink: ShotSink, runs: JourneysRun[], mode: "free" | "full"): Promise<JourneysReport> {
  const results: ReportLine[] = [];
  for (const run of runs) for (const r of run.results) results.push({ ...r, app: run.app, frames: await framesOf(sink, r.walkthrough) });
  const report = `${REPORT_DIR}/index.html`;
  const out: JourneysReport = {
    mode,
    ran: runs.map((r) => ({ what: r.app, target: r.target ?? "app", ...(r.commits ? { commits: r.commits } : {}) })),
    passed: results.filter((r) => r.pass && !r.flaky).length,
    failed: results.filter((r) => !r.pass).length,
    flaky: results.filter((r) => r.flaky).length,
    cost: Math.round(results.reduce((n, r) => n + r.cost, 0) * 10_000) / 10_000,
    report,
    url: urlOf(sink, report),
    results,
  };
  await put(sink, `${REPORT_DIR}/report.json`, JSON.stringify(out, null, 2));
  await put(sink, report, reportHtml(out));
  return out;
}

function urlOf(sink: ShotSink, rel: string): string {
  return sink.job ? jobFileUrl(sink.job.name, rel) : `/artifacts/${sink.runId}/${rel}`;
}

async function put(sink: ShotSink, rel: string, text: string): Promise<void> {
  if (sink.job) {
    const at = pathInside(sink.job.root, rel);
    await mkdir(dirname(at), { recursive: true });
    await writeFile(at, text);
  } else {
    await sink.artifacts.write(sink.runId, rel, text);
  }
}

/** A walkthrough's frames, each with its served link: read off its manifest. */
async function framesOf(sink: ShotSink, manifestUrl: string | undefined): Promise<ReportLine["frames"]> {
  if (!manifestUrl) return [];
  try {
    const text = await readManifest(sink, manifestUrl);
    if (!text) return [];
    const m = JSON.parse(text) as WalkthroughManifest;
    const base = manifestUrl.slice(0, manifestUrl.lastIndexOf("/") + 1);
    return m.frames.map((f) => ({ caption: f.caption, url: base + f.file, ...(f.failed ? { failed: f.failed } : {}) }));
  } catch {
    return [];
  }
}

async function readManifest(sink: ShotSink, url: string): Promise<string | undefined> {
  if (sink.job) {
    const prefix = jobFileUrl(sink.job.name, "");
    if (url.startsWith(prefix)) return readFile(pathInside(sink.job.root, decodeURIComponent(url.slice(prefix.length))), "utf8");
  }
  const m = /^\/artifacts\/([^/]+)\/(.+)$/.exec(url);
  if (m) return Buffer.from(await sink.artifacts.read(m[1]!, decodeURIComponent(m[2]!))).toString("utf8");
  return undefined;
}

const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const dollars = (n: number) => (n ? `$${n.toFixed(n < 0.1 ? 3 : 2)}` : "free");

/** The page: self-contained, no script. */
export function reportHtml(r: Pick<JourneysReport, "mode" | "passed" | "failed" | "cost" | "results"> & Partial<Pick<JourneysReport, "flaky" | "ran">>): string {
  const total = r.results.length;
  const lines = r.results
    .map((x) => {
      const status = x.flaky ? "flaky" : x.pass ? "passed" : x.failed?.verb === "live-data" ? "refused" : "failed";
      const failure = x.flaky && x.failed
        ? `<div class="why"><b>Failed at step ${x.failed.step} (${esc(x.failed.verb)}) the first time, passed when played again from the start.</b><br>Expected: ${esc(x.failed.expected)}<br>Saw: ${esc(x.failed.seen)}</div>`
        : x.failed
        ? `<div class="why"><b>Step ${x.failed.step}${x.failed.step ? ` (${esc(x.failed.verb)})` : ` — ${esc(x.failed.verb)}`}</b><br>Expected: ${esc(x.failed.expected)}<br>Saw: ${esc(x.failed.seen)}</div>
          <div class="choices"><span><b>Fix the app</b> — the app broke the promise; start a fix with this journey as the thing to make pass.</span><span><b>Update the test</b> — the screen changed on purpose; edit <code>journeys/${esc(x.journey)}.yaml</code> to match and run it again.</span></div>`
        : "";
      const notes = [
        ...(x.notJudged.length ? [`Not judged in free mode: step${x.notJudged.length > 1 ? "s" : ""} ${x.notJudged.join(", ")}`] : []),
        ...(x.needsFullRun?.length ? [`Needs one full run to record: ${x.needsFullRun.map(esc).join(", ")}`] : []),
      ];
      const frames = x.frames.length
        ? `<div class="frames">${x.frames.map((f) => `<figure class="${f.failed ? "bad" : ""}"><a href="${esc(f.url)}" target="_blank"><img src="${esc(f.url)}" loading="lazy" alt=""></a><figcaption>${esc(f.caption)}${f.failed ? `<br><b>${esc(f.failed)}</b>` : ""}</figcaption></figure>`).join("")}</div>`
        : "";
      return `<section class="line ${status}">
        <header><span class="badge">${status}</span><span class="name">${esc(x.app)} · ${esc(x.journey)}</span><span class="layer">${esc(x.layer)}</span><span class="cost">${dollars(x.cost)}</span></header>
        <p class="claim">${esc(x.claim)}</p>${failure}${notes.length ? `<ul class="notes">${notes.map((n) => `<li>${n}</li>`).join("")}</ul>` : ""}${frames}
      </section>`;
    })
    .join("\n");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Journey tests</title>
<style>
body{font:14px/1.45 system-ui,sans-serif;margin:0;padding:24px;background:#f7f7f8;color:#18181b}
h1{font-size:20px;margin:0 0 4px}.sum{color:#52525b;margin:0 0 20px}
.line{background:#fff;border:1px solid #e4e4e7;border-radius:10px;padding:14px 16px;margin:0 0 14px}
.line header{display:flex;gap:10px;align-items:center}.name{font-weight:600;flex:1}.layer,.cost{color:#71717a;font-size:12px}
.badge{font-size:11px;font-weight:700;text-transform:uppercase;padding:2px 8px;border-radius:99px;background:#dcfce7;color:#166534}
.failed .badge,.refused .badge{background:#fee2e2;color:#991b1b}.flaky .badge{background:#fef3c7;color:#92400e}
.ran{color:#52525b;margin:0 0 4px}.ran code{font-size:12px}
.claim{margin:8px 0}.why{background:#fef2f2;border-radius:8px;padding:8px 10px;margin:8px 0}
.choices{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:8px 0}.choices span{border:1px solid #e4e4e7;border-radius:8px;padding:8px 10px}
.notes{color:#52525b;margin:6px 0;padding-left:18px}
.frames{display:flex;gap:8px;overflow-x:auto;padding:6px 0}figure{margin:0;flex:0 0 140px}figure img{width:140px;border:1px solid #e4e4e7;border-radius:6px}
figure.bad img{border:2px solid #dc2626}figcaption{font-size:11px;color:#52525b;word-break:break-word}
</style></head><body>
<h1>Journey tests</h1>
${(r.ran ?? []).map(ranLine).join("\n")}
<p class="sum">${r.passed} of ${total} passed · ${r.failed} failed${r.flaky ? ` · ${r.flaky} flaky` : ""} · ${r.mode} mode · ${dollars(r.cost)}</p>
${lines || "<p>No journeys ran.</p>"}
</body></html>
`;
}

/** What ran, in a line: an app, or a web run and each repository at its commit. */
function ranLine(x: JourneysReport["ran"][number]): string {
  const commits = Object.entries(x.commits ?? {}).map(([repo, sha]) => `${esc(repo)} <code>${esc(sha.slice(0, 7))}</code>`);
  return `<p class="ran">${x.target === "app" ? "App" : "Web"} <b>${esc(x.what)}</b>${commits.length ? ` · ${commits.join(" · ")}` : ""}</p>`;
}

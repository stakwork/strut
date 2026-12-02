/**
 * A screenshot has two readers: the record wants it sharp, the model pays
 * for it in pixels on every later turn. So the full-frame PNG is written as
 * `shots/NNN.png` and a 0.6× copy comes back as bytes for the step to hand
 * the model.
 *
 * WHERE the PNG goes is the sink's. On a plain run, under the run's
 * artifacts, served at `/artifacts/<runId>/shots/NNN.png`. On a run launched
 * under a JOB (plans/jobs.md), in the job's own directory, served at
 * `/jobs/<job>/files/shots/NNN.png`. A job's host reads a file off strut
 * only when it can tie the link to something it launched — the job, or a run id it was handed — and a child run a job
 * agent starts through meta/run-workflow has a run id the host never saw.
 * A shot under THAT run's artifacts would be unreachable there; a job file
 * is the job's, whichever run wrote it, and stays with the job's files.
 *
 * On a job run whose host listens (a launch's `jobCallback`), the sink also
 * TELLS it: each shot is one `job.update` (`kind: "image"`) through
 * `ctx.services.jobs.notify`, so a person watching sees it land
 * (plans/live-artifacts.md §3).
 *
 * WHICH browser took the shot is the browser's to say, as it saves it
 * (`browser`: `unblockable-browser · Chromium 142`, `Playwright ·
 * Chromium 142`): the shot carries it, and so does its `job.update`
 * (`detail.browser`), and so does the PNG itself: a `Source` text chunk
 * (`withSource`), which a viewer that only holds the file reads — Jamie's
 * image card shows it beside the size (strut/views' ZoomImage). Which
 * browser a run's page is on is decided at run time (`RunBrowser`), and a
 * check always runs on strut's own, so nothing else on the record says
 * which one it was.
 *
 * `sharp` is a native module, imported lazily: a host where its binary is
 * missing fails the screenshot, not the boot.
 */
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { jobFileUrl } from "../artifact-refs.js";
import { pathInside } from "../links.js";
import type { ArtifactsCapability } from "../capabilities.js";
import type { JobUpdateInput } from "../jobs.js";

/** Where a shot is written: the run's artifacts, or the job's directory. */
export interface ShotSink {
  artifacts: ArtifactsCapability;
  runId: string;
  /** Set when the run carries a job: its id and its directory (`jobRoot`). */
  job?: { name: string; root: string };
  /** Set on a job run: `jobs.notify` for this job and run — a
   *  no-op unless the job's host registered a `jobCallback`. */
  notify?: (update: JobUpdateInput) => void;
}

/** What `browser/screenshot` (and `capture`) return: the file, where it is,
 *  its served form, and the frame's size. */
export interface Shot {
  /** `shots/NNN.png`, relative to `dir`. */
  path: string;
  /** The absolute directory `path` is relative to: the run's artifact dir, or the job's. */
  dir: string;
  /** The served form — the link strut's UI and a job's host render as an artifact. */
  url: string;
  width: number;
  height: number;
  bytes: number;
  /** The browser that took it, in its own words (`unblockable-browser · Chromium 142`); absent when a host's own browser does not say. */
  browser?: string;
}

/** The model's copy is this fraction of the frame: 1280×800 → 768×480,
 *  about 490 tokens instead of 1,365. */
export const MODEL_SCALE = 0.6;

const SHOTS = "shots";

function fileName(count: number, name?: string): string {
  return name ? `${name.replace(/\.png$/i, "").replace(/[^\w.-]+/g, "_")}.png` : `${String(count + 1).padStart(3, "0")}.png`;
}

/** The PNGs already under `shots/` — the number the next unnamed shot takes. */
async function countArtifactShots(sink: ShotSink): Promise<number> {
  return (await sink.artifacts.list(sink.runId)).filter((p) => p.startsWith(`${SHOTS}/`) && p.endsWith(".png")).length;
}

async function countJobShots(shotsDir: string): Promise<number> {
  try {
    return (await readdir(shotsDir)).filter((f) => f.endsWith(".png")).length;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return 0;
    throw err;
  }
}

/** The signature and the header chunk (13 bytes of data), which a PNG always starts with. */
const PNG_HEAD = 8 + 4 + 4 + 13 + 4;

/**
 * The PNG with `source` in a text chunk under PNG's own keyword for it,
 * `Source` ("device used to create the image"), right after the header: a
 * viewer holding the file reads it before any image data. An `iTXt` chunk,
 * uncompressed, no language: its text is UTF-8 by the spec (a `tEXt`'s is
 * Latin-1, which libvips and others read as UTF-8, garbling the `·`). Bytes
 * that do not start like a PNG come back as they are.
 */
export function withSource(png: Buffer, source: string): Buffer {
  if (png.length < PNG_HEAD || png.toString("latin1", 12, 16) !== "IHDR" || png.readUInt32BE(8) !== 13) return png;
  // type, keyword NUL, compression flag 0 and method 0, an empty language tag NUL, an empty translated keyword NUL, the text.
  const typed = Buffer.concat([Buffer.from("iTXtSource\0\0\0\0\0", "latin1"), Buffer.from(source, "utf8")]);
  const chunk = Buffer.alloc(typed.length + 8);
  chunk.writeUInt32BE(typed.length - 4, 0);
  typed.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(typed), typed.length + 4);
  return Buffer.concat([png.subarray(0, PNG_HEAD), chunk, png.subarray(PNG_HEAD)]);
}

export async function saveShot(sink: ShotSink, shot: Buffer, name?: string, browser?: string): Promise<Shot & { small: Buffer }> {
  const png = browser ? withSource(shot, browser) : shot;
  let path: string;
  let dir: string;
  let url: string;
  if (sink.job) {
    // Real paths, never through a link out of the job's folder (src/links.ts).
    const shotsDir = pathInside(sink.job.root, SHOTS);
    const file = fileName(await countJobShots(shotsDir), name);
    await mkdir(shotsDir, { recursive: true });
    await writeFile(pathInside(sink.job.root, `${SHOTS}/${file}`), png);
    path = `${SHOTS}/${file}`;
    dir = sink.job.root;
    url = jobFileUrl(sink.job.name, path);
    sink.notify?.({ kind: "image", url, state: "done", title: path, ...(browser ? { detail: { browser } } : {}) });
  } else {
    path = `${SHOTS}/${fileName(await countArtifactShots(sink), name)}`;
    await sink.artifacts.write(sink.runId, path, png);
    dir = await sink.artifacts.dir(sink.runId);
    url = `/artifacts/${sink.runId}/${path}`;
  }
  return { path, dir, url, bytes: png.length, ...(browser ? { browser } : {}), ...(await modelCopy(shot)) };
}

/** A frame's size, and the 0.6× copy the model is shown. */
export async function modelCopy(png: Buffer): Promise<{ width: number; height: number; small: Buffer }> {
  const { default: sharp } = await import("sharp");
  const meta = await sharp(png).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  const small = await sharp(png)
    .resize({ width: Math.max(1, Math.round(width * MODEL_SCALE)) })
    .png()
    .toBuffer();
  return { width, height, small };
}

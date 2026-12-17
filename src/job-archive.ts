/**
 * The transport for a job's files (plans/retention.md §7.3): a folder to one
 * gzipped tar in the bucket and back, each way checked. The record side (when
 * a job's files leave, and who brings them back) is in `src/jobs.ts`.
 *
 * The system `tar` does the work, through the shell's own door for programs
 * (`startLocal`), streamed: nothing is written beside the folder, so a full
 * disk can still be emptied, and a folder of any size goes. It keeps what a
 * folder an agent worked in holds: links, executable bits, and owners when
 * strut runs as root (a sandbox's user). Extracting, `tar` refuses a name
 * that leaves the folder (`..`, a leading `/`).
 */
import { pipeline as pipe, Writable, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import { mkdir } from "node:fs/promises";
import type { ArchivedPart } from "./core.js";
import type { ObjectStore } from "./object-store.js";
import { counting } from "./run-archive.js";
import { closed, startLocal, type Program } from "./shell.js";

/** What a program said on stderr, its last 2 KB. */
function stderrOf(program: Program): () => string {
  let text = "";
  program.stderr.on("data", (chunk: Buffer) => (text = (text + chunk.toString("utf8")).slice(-2048)));
  return () => text.trim();
}

async function finished(program: Program, said: () => string): Promise<void> {
  const { code, signal } = await closed(program);
  if (code !== 0) throw new Error(`tar ${code === null ? `was stopped (${signal})` : `exited ${code}`}${said() ? `: ${said()}` : ""}`);
}

/** Upload `entries` (names at the top of `dir`) as one gzipped tar under
 *  `key`, and check the bucket holds what was sent. Resolves to the tar's
 *  size and the object's. */
export async function uploadFolder(objects: ObjectStore, key: string, dir: string, entries: readonly string[]): Promise<{ bytes: number; size: number }> {
  // `./` first: a name that starts with `-` is never read as an option.
  const tar = startLocal({ cmd: "tar", args: ["-c", "-f", "-", ...entries.map((e) => `./${e}`)], cwd: dir });
  const said = stderrOf(tar);
  let bytes = 0;
  let size = 0;
  // The callback form destroys the chain when any part fails, which is how
  // the upload hears of it.
  const body: Readable = pipe(
    tar.stdout,
    counting((n) => (bytes += n)),
    createGzip(),
    counting((n) => (size += n)),
    () => {},
  );
  try {
    await objects.put(key, body);
  } catch (err) {
    tar.kill("SIGKILL");
    throw err;
  }
  // A tar that failed halfway still ended its stream: what was sent is not the folder.
  await finished(tar, said);
  const held = await objects.head(key);
  if (held?.size !== size) throw new Error(`"${key}" is ${held ? `${held.size} bytes` : "missing"} after an upload of ${size}`);
  return { bytes, size };
}

/** A program's stdin that the program may stop reading: `tar -x` exits at
 *  the archive's end marker, before the zeros that follow it, and how soon
 *  it closes its end is a race. What comes after is taken and dropped; the
 *  program's exit code and the bytes counted on the way judge the read. */
function mayStopReading(stdin: Writable): Writable {
  let open = true;
  const stop = () => (open = false);
  // EPIPE, or a destroyed pipe: it stopped reading.
  stdin.on("error", stop);
  stdin.on("close", stop);
  return new Writable({
    write(chunk: Buffer, _encoding, done) {
      if (!open || stdin.write(chunk)) return done();
      const go = () => {
        stdin.off("drain", go);
        stdin.off("close", go);
        done();
      };
      stdin.on("drain", go);
      stdin.on("close", go);
    },
    final(done) {
      if (open) stdin.end();
      done();
    },
  });
}

/** Bring an uploaded folder back into `dir`, over what is there. Refuses an
 *  object that is not as long as the tar its record describes. */
export async function downloadFolder(objects: ObjectStore, part: ArchivedPart, dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const tar = startLocal({ cmd: "tar", args: ["-x", "-f", "-"], cwd: dir, stdin: true });
  const said = stderrOf(tar);
  let bytes = 0;
  try {
    await pipeline(await objects.get(part.key), createGunzip(), counting((n) => (bytes += n)), mayStopReading(tar.stdin!));
  } catch (err) {
    tar.kill("SIGKILL");
    throw new Error(`"${part.key}" could not be read back${said() ? ` (tar: ${said()})` : ""}: ${err instanceof Error ? err.message : String(err)}`);
  }
  await finished(tar, said);
  if (bytes !== part.bytes) throw new Error(`"${part.key}" holds ${bytes} bytes of tar where ${part.bytes} were archived`);
}

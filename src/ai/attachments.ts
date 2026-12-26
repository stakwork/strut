import { randomBytes } from "node:crypto";
import { readFileSync, rmSync, statSync } from "node:fs";
import { appendFile, mkdir, open, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { z } from "zod";
import { handToSandbox } from "../agent-launcher/runs.js";
import type { ArtifactsCapability } from "../capabilities.js";
import type { RunAttachment } from "../core.js";

/**
 * Files a person attaches to a builder chat message (`POST /chat {
 * attachments }`). Each one is saved under `<dataDir>/uploads/<chatId>/` —
 * where the builder's bash and a test run can read it — and becomes parts of
 * the user message, in `messages.jsonl` like any other content:
 *
 *   - an image (png, jpeg, gif, webp) or a PDF: a `file` part, so the model
 *     SEES it (every aieo provider takes images; PDFs natively on anthropic,
 *     google, openai);
 *   - text (md, txt, csv, json, code — anything that decodes as UTF-8): its
 *     text, inline;
 *   - a Word document (.docx, .doc): its extracted text, inline;
 *   - anything else: saved only — the model reads it with bash.
 *
 * Each file is announced by one text part whose first line is
 * `[attachment] <name> (<media type>, <size>) — saved at <path>`; text and
 * Word content follow it in the same part, an image or a PDF comes as the
 * next part. The UI folds those parts into chips (`kit/src/folds/transcript.ts`).
 * The bytes ride in the history the chat replays every turn, so a message
 * SHOWS a model at most `MAX_INLINE_BYTES` of images and PDFs together —
 * well under a provider's request limit (Anthropic: 32 MB) — and announces
 * the rest by their path (`messageParts`); the web UI downscales a large
 * image before it sends it.
 *
 * A file comes inline, base64 in the request (`data`), or — over 10 MB,
 * the kit's `fileData` — in PARTS first (`app/upload`, `appendUploadPart`),
 * the request naming it by its `upload` id: a 200 MB file is never one
 * JSON string on the server or in the page.
 *
 * A RUN takes the same files (`POST …/run { attachments }` — a host's
 * message to the orchestrator): validated with the same caps, saved under
 * the run's artifacts instead (`saveRunAttachments`), recorded on
 * `run.start` without the bytes, and put on each `agent` step's prompt as
 * the same parts (`loadRunAttachments`).
 */

export const ATTACHMENT_PREFIX = "[attachment]";
export const MAX_ATTACHMENTS = 10;
/** One file, decoded: a whole scanned book or dissertation as one PDF. */
export const MAX_ATTACHMENT_BYTES = 200 * 1024 * 1024;
/** One image — Anthropic refuses a larger one. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** Every file of one message together. */
export const MAX_ATTACHMENTS_TOTAL_BYTES = 200 * 1024 * 1024;
/** The images and PDFs one message shows a model, together (`messageParts`):
 *  the rest are saved and named, not sent. */
export const MAX_INLINE_BYTES = 15 * 1024 * 1024;
/** Text inlined per file; the rest is in the saved file. */
export const ATTACHMENT_TEXT_MAX_CHARS = 200_000;

/** One attachment as `POST /chat` takes it. `data` is base64, or a data URL
 *  (its media type is used when `mediaType` is absent); or `upload`, a file
 *  sent in parts first (`appendUploadPart`). */
export interface AttachmentInput {
  name: string;
  mediaType?: string;
  data?: string;
  upload?: string;
}

/** `AttachmentInput` as a step's config takes it. */
export const attachmentInputSchema = z.object({
  name: z.string().min(1),
  mediaType: z.string().optional(),
  data: z.string().optional().describe("The bytes: base64, or a data URL."),
  upload: z.string().optional().describe("Instead of data: a file sent in parts first (app/upload's `upload`)."),
});

/** A validated attachment, decoded. */
export interface Attachment {
  name: string;
  mediaType: string;
  bytes: Buffer;
}

type Kind = "image" | "pdf" | "word" | "text" | "file";

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** Whether a file of this type is shown to a model as an image. */
export const isImageType = (mediaType: string): boolean => IMAGE_TYPES.has(mediaType);

const WORD_TYPES = new Set([
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);
const BY_EXTENSION: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".html": "text/html",
};

/** Validate and decode `POST /chat`'s `attachments`. Throws with the message
 *  a 400 carries; nothing has been written yet. `totalBytes` is the most
 *  the files may be together (a stranger's launch passes its own, smaller).
 *
 *  Every file is held to the caps by its SIZE before a file sent in parts
 *  is read: ten 200 MB uploads are refused as they lie on disk, never read
 *  into memory first (2 GB). The call that names an upload takes it,
 *  refused or not. */
export function parseAttachments(raw: unknown, totalBytes = MAX_ATTACHMENTS_TOTAL_BYTES): Attachment[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error("attachments must be an array");
  if (raw.length > MAX_ATTACHMENTS) throw new Error(`at most ${MAX_ATTACHMENTS} attachments per message`);
  const opened: OpenAttachment[] = [];
  try {
    raw.forEach((item, i) => opened.push(openAttachment(item, `attachments[${i}]`)));
    checkSizes(opened, totalBytes);
  } catch (err) {
    for (const a of opened) a.drop();
    throw err;
  }
  return opened.map((a) => ({ name: a.name, mediaType: a.mediaType, bytes: a.read() }));
}

/** The caps every set of files a person sends is held to — a chat message,
 *  a launch, a worker's answer (plans/human-steps.md §5.6) — and an agent's
 *  listed files: at most `MAX_ATTACHMENTS`, an image `MAX_IMAGE_BYTES`, any
 *  other file `MAX_ATTACHMENT_BYTES`, `MAX_ATTACHMENTS_TOTAL_BYTES`
 *  together. Throws the first one broken; returns `list`. */
export function checkAttachmentCaps<T extends Attachment>(list: T[]): T[] {
  checkSizes(list.map((a) => ({ name: a.name, mediaType: a.mediaType, size: a.bytes.length })));
  return list;
}

function checkSizes(list: Array<{ name: string; mediaType: string; size: number }>, totalBytes = MAX_ATTACHMENTS_TOTAL_BYTES): void {
  if (list.length > MAX_ATTACHMENTS) throw new Error(`at most ${MAX_ATTACHMENTS} attachments at once`);
  let total = 0;
  for (const a of list) {
    const cap = IMAGE_TYPES.has(a.mediaType) ? MAX_IMAGE_BYTES : MAX_ATTACHMENT_BYTES;
    if (a.size > cap) throw new Error(`${a.name} is ${formatBytes(a.size)}; the limit is ${formatBytes(cap)}`);
    total += a.size;
    if (total > totalBytes) throw new Error(`attachments total more than ${formatBytes(totalBytes)} in one message`);
  }
}

/** One `{ name, mediaType?, data }` decoded — base64 or a data URL, the
 *  media type from the data URL or the extension when not given — or one
 *  `{ name, mediaType?, upload }` read from where its parts were put. No
 *  size cap: the caller's. `label` names it in an error. */
export function decodeAttachment(item: unknown, label: string): Attachment {
  const a = openAttachment(item, label);
  return { name: a.name, mediaType: a.mediaType, bytes: a.read() };
}

/** An attachment checked but not yet read: an inline one's bytes are in the
 *  request already; a file sent in parts has its size on disk, and its bytes
 *  are read by `read()` alone (and taken), or it is let go by `drop()`. */
interface OpenAttachment {
  name: string;
  mediaType: string;
  size: number;
  read(): Buffer;
  drop(): void;
}

/** Is this a file as a call names one by its `upload` (`{ name,
 *  mediaType?, upload }`, sent in parts first) — the one test every reader
 *  of a call's files applies (`openAttachment`), and what a relay to another
 *  box looks for (src/apps/peer-pages.ts)? */
export function namesUpload(item: unknown): item is { name: string; mediaType?: string; upload: string } {
  const a = item as Partial<AttachmentInput> | null;
  return !!a && typeof a === "object" && !Array.isArray(a) && typeof a.name === "string" && !!a.name.trim() && typeof a.upload === "string" && a.data === undefined;
}

function openAttachment(item: unknown, label: string): OpenAttachment {
  const a = item as Partial<AttachmentInput> | null;
  if (!a || typeof a.name !== "string" || !a.name.trim()) throw new Error(`${label}.name (string) is required`);
  const name = a.name.trim();
  if (namesUpload(a)) {
    const { path, size } = openUpload(a.upload, `${label} (${name})`);
    const drop = () => rmSync(path, { force: true });
    return {
      name,
      mediaType: normalizeType(a.mediaType, name),
      size,
      // Read whole and taken: one call names it once, so a 200 MB file is
      // not left on the disk beside where it was saved.
      read: () => {
        const bytes = readFileSync(path);
        drop();
        return bytes;
      },
      drop,
    };
  }
  if (typeof a.data !== "string") throw new Error(`${label}.data (base64 string) or ${label}.upload is required`);
  let data = a.data;
  let fromUrl: string | undefined;
  const m = /^data:([^;,]*)(?:;[^,]*)?;base64,/.exec(data);
  if (m) {
    fromUrl = m[1] || undefined;
    data = data.slice(m[0].length);
  }
  if (!/^[A-Za-z0-9+/\s]*={0,2}\s*$/.test(data)) throw new Error(`${label} (${name}): data is not base64`);
  const bytes = Buffer.from(data, "base64");
  return { name, mediaType: normalizeType(a.mediaType ?? fromUrl, name), size: bytes.length, read: () => bytes, drop: () => {} };
}

/** The given media type, else the extension's; a browser sends "" or
 *  `application/octet-stream` for anything it does not know. */
export function normalizeType(given: string | undefined, name: string): string {
  const t = given?.trim().toLowerCase();
  if (t && t !== "application/octet-stream") return t === "image/jpg" ? "image/jpeg" : t;
  return BY_EXTENSION[extname(name).toLowerCase()] ?? "application/octet-stream";
}

function kindOf(a: Attachment): Kind {
  const ext = extname(a.name).toLowerCase();
  if (IMAGE_TYPES.has(a.mediaType)) return "image";
  if (a.mediaType === "application/pdf") return "pdf";
  if (WORD_TYPES.has(a.mediaType) || ext === ".docx" || ext === ".doc") return "word";
  return utf8(a.bytes) !== null ? "text" : "file";
}

/** The bytes as text when they are UTF-8 with no NUL — what "a text file"
 *  means here, whatever the browser called its type. */
function utf8(bytes: Buffer): string | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return text.includes("\u0000") ? null : text;
  } catch {
    return null;
  }
}

/** Write each attachment under `<dataDir>/uploads/<chatId>/`, never over an
 *  earlier one of the same name (an earlier message's path stays true).
 *  Returns the absolute paths, in order. */
export async function saveAttachments(dataDir: string, chatId: string, list: Attachment[]): Promise<string[]> {
  const dir = resolve(dataDir, "uploads", chatId);
  const paths: string[] = [];
  for (const a of list) paths.push(await writeNewFile(dir, a.name, a.bytes));
  return paths;
}

/** Write `bytes` into `dir` under `name` made safe, never over a file
 *  already there: a taken name is numbered (`photo-2.jpg`). Returns the
 *  absolute path written. */
export async function writeNewFile(dir: string, name: string, bytes: Buffer): Promise<string> {
  await mkdir(dir, { recursive: true });
  const safe = safeName(name);
  const ext = extname(safe);
  const stem = safe.slice(0, safe.length - ext.length);
  for (let n = 1; ; n++) {
    const path = join(dir, n === 1 ? safe : `${stem}-${n}${ext}`);
    try {
      await writeFile(path, bytes, { flag: "wx" });
      return path;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
}

/** `name` made safe, numbered past the names in `taken` (`photo-2.jpg`),
 *  and added to it. */
export function freeName(name: string, taken: Set<string>): string {
  const safe = safeName(name);
  const ext = extname(safe);
  const stem = safe.slice(0, safe.length - ext.length);
  let file = safe;
  for (let n = 2; taken.has(file); n++) file = `${stem}-${n}${ext}`;
  taken.add(file);
  return file;
}

function safeName(name: string): string {
  const s = basename(name.replace(/\\/g, "/"))
    .replace(/[^\w.\- ]+/g, "_")
    .replace(/^[.\s]+/, "")
    .slice(-120)
    .trim();
  return s || "attachment";
}

/** A RUN's attachments (`POST …/run { attachments }`): written under the
 *  run's artifacts as `attachments/<name>` when the run starts — a name
 *  repeated in the launch numbered as above — and served with the run's
 *  other files. Returns what the run records: never the bytes. */
export async function saveRunAttachments(
  artifacts: ArtifactsCapability,
  runId: string,
  list: Attachment[],
): Promise<RunAttachment[]> {
  const taken = new Set<string>();
  const saved: RunAttachment[] = [];
  let written: string | undefined;
  for (const a of list) {
    const path = `attachments/${freeName(a.name, taken)}`;
    written = await artifacts.write(runId, path, a.bytes);
    saved.push({ name: a.name, mediaType: a.mediaType, size: a.bytes.length, path });
  }
  // Container mode: the run's sandbox user's, like every file strut writes
  // into a folder a sandbox mounts (plans/agent-containers.md §2.3).
  if (written) await handToSandbox(dirname(written));
  return saved;
}

/** A run's saved attachments read back from its artifacts, bytes and all:
 *  for the agent's prompt, and for a job they are handed on to. */
export async function loadRunAttachments(
  artifacts: ArtifactsCapability,
  runId: string,
  list: RunAttachment[],
): Promise<Array<Attachment & { savedAt: string }>> {
  const dir = await artifacts.dir(runId);
  return Promise.all(
    list.map(async (r) => ({
      name: r.name,
      mediaType: r.mediaType,
      bytes: Buffer.from(await artifacts.read(runId, r.path)),
      savedAt: join(dir, r.path),
    })),
  );
}

/** One file a step LISTS (the agent's `attachments`, the image step's
 *  `images`): a path under the run's artifacts, or what a `human` step's
 *  `attachments` hands out. */
export const listedFileSchema = z.union([
  z.string().min(1),
  z.object({ path: z.string().min(1), name: z.string().optional(), mediaType: z.string().optional() }),
]);
export type ListedFile = z.infer<typeof listedFileSchema>;

/** The files a step lists, read from the run's artifacts and held to the
 *  caps (`checkAttachmentCaps`). Throws naming the first that is not a file
 *  of the run, or the cap it breaks. */
export async function loadListedFiles(
  artifacts: ArtifactsCapability,
  runId: string,
  list: ListedFile[],
): Promise<Array<Attachment & { path: string; savedAt: string }>> {
  const dir = await artifacts.dir(runId);
  const loaded = await Promise.all(
    list.map(async (e) => {
      const path = typeof e === "string" ? e : e.path;
      const name = (typeof e === "string" ? undefined : e.name) || basename(path);
      let bytes: Buffer;
      try {
        bytes = Buffer.from(await artifacts.read(runId, path));
      } catch (err) {
        throw new Error(`${JSON.stringify(path)} is not a file of this run (${err instanceof Error ? err.message : String(err)})`);
      }
      return { name, mediaType: normalizeType(typeof e === "string" ? undefined : e.mediaType, name), bytes, path, savedAt: join(dir, path) };
    }),
  );
  return checkAttachmentCaps(loaded);
}

/** The files a step shows its model, read as the agent step's `attachments`
 *  is: `true` the ones the run was launched with (`launched`, each from its
 *  own run's artifacts), `false` none, a LIST exactly those files of the run
 *  (`loadListedFiles`, its caps). */
export async function attachedFiles(
  artifacts: ArtifactsCapability | undefined,
  runId: string,
  which: boolean | ListedFile[],
  launched: RunAttachment[] = [],
): Promise<Attachment[]> {
  const list = which === true ? launched : which === false ? [] : which;
  if (!list.length) return [];
  if (!artifacts) throw new Error("the run has files to show, but no artifacts capability to read them from");
  if (which !== true) return loadListedFiles(artifacts, runId, which as ListedFile[]);
  return Promise.all(
    launched.map(async (r) => ({ name: r.name, mediaType: r.mediaType, bytes: Buffer.from(await artifacts.read(r.runId ?? runId, r.path)) })),
  );
}

/** A file's text when it is text or a Word document, cut to the text cap;
 *  undefined for anything else (an image, a PDF, other bytes). */
export async function fileText(a: Attachment): Promise<string | undefined> {
  const kind = kindOf(a);
  if (kind === "text") return capText(utf8(a.bytes)!);
  if (kind === "word") return capText(await wordText(a.bytes));
  return undefined;
}

/** A saved file as `messageParts` takes it: its bytes read only when it is
 *  shown. */
export interface SavedFile {
  name: string;
  mediaType: string;
  size: number;
  savedAt: string;
  bytes(): Promise<Buffer>;
}

/** The user-message parts for one message's saved files, in order: each
 *  shown as `attachmentParts` says while the images and PDFs shown stay
 *  within `MAX_INLINE_BYTES` together (text is cut to its own cap); a file
 *  past that, or larger than it, is announced by its path and never read. */
export async function messageParts(files: SavedFile[]): Promise<unknown[]> {
  const parts: unknown[] = [];
  let shown = 0;
  for (const f of files) {
    const sendsBytes = IMAGE_TYPES.has(f.mediaType) || f.mediaType === "application/pdf";
    const fits = f.size <= MAX_INLINE_BYTES && (!sendsBytes || shown + f.size <= MAX_INLINE_BYTES);
    if (!fits) {
      parts.push({ type: "text", text: `${headerOf(f.name, f.mediaType, f.size, f.savedAt)}\n\nNot shown inline (over the ${formatBytes(MAX_INLINE_BYTES)} a message shows); inspect the file with bash.` });
      continue;
    }
    if (sendsBytes) shown += f.size;
    parts.push(...(await attachmentParts({ name: f.name, mediaType: f.mediaType, bytes: await f.bytes() }, f.savedAt)));
  }
  return parts;
}

function headerOf(name: string, mediaType: string, size: number, savedAt: string): string {
  return `${ATTACHMENT_PREFIX} ${name} (${mediaType}, ${formatBytes(size)}) — saved at ${savedAt}`;
}

/** The user-message parts for one saved attachment (see the module doc). */
export async function attachmentParts(a: Attachment, savedAt: string): Promise<unknown[]> {
  const header = headerOf(a.name, a.mediaType, a.bytes.length, savedAt);
  const kind = kindOf(a);
  if (kind === "image" || kind === "pdf") {
    return [
      { type: "text", text: header },
      { type: "file", data: a.bytes.toString("base64"), mediaType: a.mediaType, filename: a.name },
    ];
  }
  if (kind === "text") return [{ type: "text", text: `${header}\n\n${capText(utf8(a.bytes)!)}` }];
  if (kind === "word") {
    try {
      return [{ type: "text", text: `${header}\n\n${capText(await wordText(a.bytes))}` }];
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      return [{ type: "text", text: `${header}\n\nCould not read it as a Word document (${why}); inspect the file with bash.` }];
    }
  }
  return [{ type: "text", text: `${header}\n\nNot shown inline (not text, an image or a PDF); inspect the file with bash.` }];
}

/** A .docx's or a .doc's text: body, then headers / footnotes when present. */
async function wordText(bytes: Buffer): Promise<string> {
  // Lazy, like a lib step's SDK: only a message with a Word file loads it.
  const { default: WordExtractor } = await import("word-extractor");
  const doc = await new WordExtractor().extract(bytes);
  return [doc.getBody(), doc.getFootnotes(), doc.getEndnotes()]
    .map((s) => s.trim())
    .filter(Boolean)
    .join("\n\n");
}

function capText(text: string): string {
  if (text.length <= ATTACHMENT_TEXT_MAX_CHARS) return text;
  return `${text.slice(0, ATTACHMENT_TEXT_MAX_CHARS)}\n\n[… cut at ${ATTACHMENT_TEXT_MAX_CHARS.toLocaleString("en")} of ${text.length.toLocaleString("en")} chars; the whole file is at the path above]`;
}

/** Where files sent in parts wait to be named by a request: the OS's temp
 *  folder, so `decodeAttachment` reads one wherever it is called. */
export const UPLOADS_DIR = join(tmpdir(), "strut-uploads");
/** How long a file sent in parts waits to be named by a call — which takes
 *  it, once; one never named is removed when an upload starts after that. */
export const UPLOAD_KEEP_MS = 60 * 60 * 1000;
const UPLOAD_ID = /^[A-Za-z0-9_-]{24}$/;

/** Error prefix when a partial upload is no longer on disk (expired or already taken),
 *  telling clients to restart cleanly from byte 0. */
export const UPLOAD_EXPIRED_PREFIX = "upload_expired:";

/** One PART of a file sent in parts: `bytes` written at `at` (0 to start one,
 *  with no `upload`). Idempotent on retries:
 *  - `at === size`: appends `bytes` and returns `{ upload, size: size + bytes.length }`.
 *  - `at < size` and `at + bytes.length <= size`: verifies `bytes` matches the
 *    existing slice `[at, at + bytes.length)` on disk; if identical, returns
 *    `{ upload, size }` (no-op); if different, throws a conflict error.
 *  - `at < size` and `at + bytes.length > size`: verifies overlap `[at, size)`;
 *    if identical, appends only the tail `[size - at, bytes.length)` and returns
 *    `{ upload, size: at + bytes.length }`.
 *  - `at > size`: throws an offset-mismatch error.
 *  - Missing/expired `upload`: throws `upload_expired: ...` so clients restart
 *    cleanly from byte 0.
 *  Refused past `MAX_ATTACHMENT_BYTES`. */
export async function appendUploadPart(upload: string | undefined, at: number, bytes: Buffer): Promise<{ upload: string; size: number }> {
  const dir = UPLOADS_DIR;
  await mkdir(dir, { recursive: true });
  let size = 0;
  if (upload === undefined) {
    if (at !== 0) throw new Error(`a new upload starts at 0, not ${at}`);
    await sweepUploads(dir);
    upload = randomBytes(18).toString("base64url");
  } else {
    if (!UPLOAD_ID.test(upload)) throw new Error(`no upload ${JSON.stringify(upload)}`);
    const path = join(dir, upload);
    size = (await stat(path).catch(() => null))?.size ?? -1;
    if (size < 0) {
      throw new Error(`${UPLOAD_EXPIRED_PREFIX} no upload ${upload} — one is named by one call, within ${UPLOAD_KEEP_MS / 60_000} minutes; send the file again`);
    }
    if (at > size) throw new Error(`upload ${upload} has ${size} bytes, and this part is for ${at}`);
    if (at < size) {
      const overlapLen = Math.min(size, at + bytes.length) - at;
      if (overlapLen > 0) {
        const existing = Buffer.alloc(overlapLen);
        const fh = await open(path, "r");
        try {
          const { bytesRead } = await fh.read(existing, 0, overlapLen, at);
          if (bytesRead !== overlapLen || !existing.equals(bytes.subarray(0, overlapLen))) {
            throw new Error(`upload ${upload} conflict at ${at}: bytes differ from already-written data`);
          }
        } finally {
          await fh.close();
        }
      }
      if (at + bytes.length <= size) return { upload, size };
      const tail = bytes.subarray(overlapLen);
      if (at + bytes.length > MAX_ATTACHMENT_BYTES) {
        await rm(path, { force: true });
        throw new Error(`the file is over ${formatBytes(MAX_ATTACHMENT_BYTES)}, the most one file may be`);
      }
      await appendFile(path, tail, { flag: "a" });
      return { upload, size: at + bytes.length };
    }
  }
  if (size + bytes.length > MAX_ATTACHMENT_BYTES) {
    await rm(join(dir, upload), { force: true });
    throw new Error(`the file is over ${formatBytes(MAX_ATTACHMENT_BYTES)}, the most one file may be`);
  }
  await appendFile(join(dir, upload), bytes, { flag: size === 0 ? "wx" : "a" });
  return { upload, size: size + bytes.length };
}

/** The size of one part of a file sent in parts: the kit's `FILE_PART_BYTES`
 *  (kit/src/hooks.ts), what a relay to another box sends too. */
export const UPLOAD_PART_BYTES = 10 * 1024 * 1024;

/** A file sent in parts, as a call names it: where it waits and its size
 *  there, nothing read. Throws when there is none. */
export function openUpload(upload: string, label: string): { path: string; size: number } {
  if (!UPLOAD_ID.test(upload)) throw new Error(`${label}: no upload ${JSON.stringify(upload)}`);
  const path = join(UPLOADS_DIR, upload);
  const size = statSync(path, { throwIfNoEntry: false })?.size;
  if (size === undefined) {
    throw new Error(`${label}: no upload ${upload} — ${UPLOAD_EXPIRED_PREFIX} one is named by one call, within ${UPLOAD_KEEP_MS / 60_000} minutes; send the file again`);
  }
  return { path, size };
}

async function sweepUploads(dir: string): Promise<void> {
  const old = Date.now() - UPLOAD_KEEP_MS;
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const at = (await stat(join(dir, name)).catch(() => null))?.mtimeMs;
    if (at !== undefined && at < old) await rm(join(dir, name), { force: true });
  }
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

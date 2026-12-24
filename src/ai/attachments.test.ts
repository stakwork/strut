import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, readdir, rm, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ATTACHMENT_TEXT_MAX_CHARS,
  MAX_ATTACHMENTS,
  MAX_INLINE_BYTES,
  appendUploadPart,
  attachmentParts,
  checkAttachmentCaps,
  loadRunAttachments,
  messageParts,
  parseAttachments,
  saveAttachments,
  saveRunAttachments,
  UPLOADS_DIR,
  type Attachment,
} from "./attachments.js";
import { fileArtifactsCapability } from "../capabilities.js";

const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64");
const one = (input: object) => parseAttachments([input])[0]!;

describe("chat attachments", () => {
  it("parse: the media type comes from the field, else the data URL, else the extension", () => {
    assert.deepEqual(parseAttachments(undefined), []);
    assert.equal(one({ name: "a.png", mediaType: "image/jpg", data: b64("x") }).mediaType, "image/jpeg");
    assert.equal(one({ name: "a", data: `data:image/webp;base64,${b64("x")}` }).mediaType, "image/webp");
    assert.equal(one({ name: "spec.DOCX", mediaType: "application/octet-stream", data: b64("x") }).mediaType,
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    assert.equal(one({ name: "blob", data: b64("x") }).mediaType, "application/octet-stream");
    assert.throws(() => parseAttachments(Array.from({ length: MAX_ATTACHMENTS + 1 }, () => ({ name: "a", data: "" }))), /at most 10/);
    assert.throws(() => parseAttachments([{ name: " ", data: "" }]), /name \(string\) is required/);
  });

  it("caps: 200 MB a file and together, 5 MB an image", () => {
    const MB = 1024 * 1024;
    // The caps read the size alone: no 200 MB buffer is made to test them.
    const sized = (name: string, mediaType: string, mb: number) => ({ name, mediaType, bytes: { length: mb * MB } as Buffer }) satisfies Attachment;
    assert.equal(checkAttachmentCaps([sized("thesis.pdf", "application/pdf", 200)]).length, 1);
    assert.throws(() => checkAttachmentCaps([sized("thesis.pdf", "application/pdf", 201)]), /thesis\.pdf is 201\.0 MB; the limit is 200\.0 MB/);
    assert.throws(() => checkAttachmentCaps([sized("a.pdf", "application/pdf", 150), sized("b.pdf", "application/pdf", 60)]), /total more than 200\.0 MB/);
    assert.throws(() => checkAttachmentCaps([sized("a.png", "image/png", 6)]), /a\.png is 6\.0 MB; the limit is 5\.0 MB/);
  });

  it("a file sent in parts: each part at the size so far, then named by its upload wherever data goes", async () => {
    const first = await appendUploadPart(undefined, 0, Buffer.from("hello "));
    assert.match(first.upload, /^[A-Za-z0-9_-]{24}$/);
    assert.equal(first.size, 6);
    await assert.rejects(appendUploadPart(first.upload, 0, Buffer.from("again")), /conflict at 0/);
    await assert.rejects(appendUploadPart(first.upload, 10, Buffer.from("gap")), /has 6 bytes, and this part is for 10/);
    assert.deepEqual(await appendUploadPart(first.upload, 0, Buffer.from("hello ")), { upload: first.upload, size: 6 }, "identical retry is idempotent");
    assert.deepEqual(await appendUploadPart(first.upload, 3, Buffer.from("lo wor")), { upload: first.upload, size: 9 }, "matching overlap appends tail");
    assert.deepEqual(await appendUploadPart(first.upload, 9, Buffer.from("ld")), { upload: first.upload, size: 11 });
    await assert.rejects(appendUploadPart("AAAAAAAAAAAAAAAAAAAAAAAA", 0, Buffer.from("x")), /^Error: upload_expired:|upload_expired:/);
    await assert.rejects(appendUploadPart(undefined, 6, Buffer.from("x")), /starts at 0/);
    await assert.rejects(appendUploadPart("nope", 0, Buffer.from("x")), /no upload "nope"/);

    const [file] = parseAttachments([{ name: "notes.txt", upload: first.upload }]);
    assert.deepEqual([file!.name, file!.mediaType, file!.bytes.toString()], ["notes.txt", "text/plain", "hello world"]);
    assert.throws(() => parseAttachments([{ name: "notes.txt", upload: first.upload }]), /send the file again/, "one call takes it");
    assert.throws(() => parseAttachments([{ name: "x.pdf", upload: "AAAAAAAAAAAAAAAAAAAAAAAA" }]), /no upload AAAA.*send the file again/);
    assert.throws(() => parseAttachments([{ name: "x.pdf" }]), /data \(base64 string\) or attachments\[0\]\.upload is required/);
  });

  it("files sent in parts are held to the caps by their size before any is read; the refused call takes them", async () => {
    const MB = 1024 * 1024;
    // 150 MB uploads, sparse and unreadable: a call that read them before
    // the total cap would fail on the read (EACCES), not on the cap. (As root
    // a mode-000 file still reads; there this checks the refusal alone.)
    const big = async () => {
      const { upload } = await appendUploadPart(undefined, 0, Buffer.from("%PDF"));
      await truncate(join(UPLOADS_DIR, upload), 150 * MB);
      await chmod(join(UPLOADS_DIR, upload), 0o000);
      return upload;
    };
    const named = [{ name: "a.pdf", upload: await big() }, { name: "b.pdf", upload: await big() }];
    assert.throws(() => parseAttachments(named), /attachments total more than 200\.0 MB/);
    assert.throws(() => parseAttachments(named.slice(0, 1)), /no upload .*send the file again/, "the refused call took them");
    // A smaller total, as a stranger's launch passes: refused by size too.
    const one = [{ name: "c.pdf", upload: await big() }];
    assert.throws(() => parseAttachments(one, 15 * MB), /attachments total more than 15\.0 MB/);
  });

  it("save: under uploads/<chat>/, never outside it, never over an earlier file of the same name", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "strut-attach-"));
    try {
      const list = parseAttachments([
        { name: "../../etc/passwd", data: b64("a") },
        { name: "notes.md", data: b64("first") },
        { name: "notes.md", data: b64("second") },
        { name: ".env", data: b64("b") },
        { name: "a/b\\c?.txt", data: b64("c") },
      ]);
      const paths = await saveAttachments(dataDir, "chat1", list);
      const dir = join(dataDir, "uploads", "chat1");
      assert.deepEqual(paths, ["passwd", "notes.md", "notes-2.md", "env", "c_.txt"].map((n) => join(dir, n)));
      assert.deepEqual((await readdir(dir)).sort(), ["c_.txt", "env", "notes-2.md", "notes.md", "passwd"]);
      assert.equal(await readFile(join(dir, "notes.md"), "utf8"), "first");
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("a run's: under its artifacts' attachments/, a repeated name numbered; recorded without the bytes, read back with them", async () => {
    const root = await mkdtemp(join(tmpdir(), "strut-attach-"));
    try {
      const artifacts = fileArtifactsCapability(root);
      const list = parseAttachments([
        { name: "../../etc/passwd", data: b64("a") },
        { name: "shot.png", data: b64("first") },
        { name: "shot.png", data: b64("second") },
      ]);
      const saved = await saveRunAttachments(artifacts, "1000", list);
      assert.deepEqual(saved, [
        { name: "../../etc/passwd", mediaType: "application/octet-stream", size: 1, path: "attachments/passwd" },
        { name: "shot.png", mediaType: "image/png", size: 5, path: "attachments/shot.png" },
        { name: "shot.png", mediaType: "image/png", size: 6, path: "attachments/shot-2.png" },
      ]);
      assert.deepEqual(await artifacts.list("1000"), ["attachments/passwd", "attachments/shot-2.png", "attachments/shot.png"]);
      const loaded = await loadRunAttachments(artifacts, "1000", saved.slice(2));
      assert.equal(loaded[0]!.bytes.toString(), "second");
      assert.equal(loaded[0]!.savedAt, join(root, "1000", "attachments", "shot-2.png"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("parts: an image is a file part after its line; text inline, cut past the cap; a binary file is announced only", async () => {
    const png = one({ name: "a.png", data: b64("\x89PNG") });
    assert.deepEqual(await attachmentParts(png, "/u/a.png"), [
      { type: "text", text: "[attachment] a.png (image/png, 5 B) — saved at /u/a.png" },
      { type: "file", data: b64("\x89PNG"), mediaType: "image/png", filename: "a.png" },
    ]);

    // Any UTF-8, whatever the browser called it (a .ts file arrives as video/mp2t).
    const [code] = (await attachmentParts(one({ name: "x.ts", mediaType: "video/mp2t", data: b64("const x = 1;") }), "/u/x.ts")) as any[];
    assert.equal(code.text, "[attachment] x.ts (video/mp2t, 12 B) — saved at /u/x.ts\n\nconst x = 1;");

    const long = "y".repeat(ATTACHMENT_TEXT_MAX_CHARS + 5);
    const [cut] = (await attachmentParts(one({ name: "big.txt", data: b64(long) }), "/u/big.txt")) as any[];
    assert.match(cut.text, /\n\n\[… cut at 200,000 of 200,005 chars; the whole file is at the path above\]$/);

    const [bin] = (await attachmentParts(one({ name: "x.xlsx", data: b64(Buffer.from([0x50, 0x4b, 0, 0xff])) }), "/u/x.xlsx")) as any[];
    assert.match(bin.text, /^\[attachment\] x\.xlsx \(application\/octet-stream, 4 B\) — saved at \/u\/x\.xlsx\n\nNot shown inline/);
  });

  it("a message shows a model at most MAX_INLINE_BYTES of images and PDFs; the rest are named by their path, never read", async () => {
    const pdf = (name: string, size: number, bytes?: Buffer) => ({
      name,
      mediaType: "application/pdf",
      size,
      savedAt: `/u/${name}`,
      bytes: async () => bytes ?? assert.fail(`${name} was read`),
    });
    const ten = Buffer.alloc(10 * 1024 * 1024, 1);
    const parts = (await messageParts([pdf("a.pdf", ten.length, ten), pdf("thesis.pdf", 200 * 1024 * 1024), pdf("b.pdf", ten.length)])) as any[];
    assert.deepEqual(parts.map((p) => p.type), ["text", "file", "text", "text"]);
    assert.equal(parts[1].filename, "a.pdf");
    assert.match(parts[2].text, /^\[attachment\] thesis\.pdf \(application\/pdf, 200\.0 MB\) — saved at \/u\/thesis\.pdf\n\nNot shown inline \(over the 15\.0 MB a message shows\)/);
    assert.match(parts[3].text, /^\[attachment\] b\.pdf .*\n\nNot shown inline/, "past the message's budget");
    assert.equal(MAX_INLINE_BYTES, 15 * 1024 * 1024);
  });

  it("parts: a .docx and a .doc become their text; a broken one says so", async () => {
    for (const name of ["spec.docx", "spec.doc"]) {
      const bytes = await readFile(new URL(`./fixtures/${name}`, import.meta.url));
      const [part] = (await attachmentParts(one({ name, data: b64(bytes) }), `/u/${name}`)) as any[];
      assert.match(part.text, /\n\nClip Spec\nCut the video at every chapter marker\.\nOutput one MP4 per chapter\.$/, name);
    }
    const [bad] = (await attachmentParts(one({ name: "bad.docx", data: b64("not a zip") }), "/u/bad.docx")) as any[];
    assert.match(bad.text, /\n\nCould not read it as a Word document \(.+\); inspect the file with bash\.$/);
  });
});

describe("strut's public entry", () => {
  it("hands a package's step the reader strut's own steps use: a file sent in parts is read, and taken, by the call that names it", async () => {
    const entry = await import("../index.js");
    assert.equal(entry.parseAttachments, parseAttachments);
    assert.deepEqual([entry.MAX_ATTACHMENT_BYTES, entry.MAX_IMAGE_BYTES, entry.MAX_ATTACHMENTS_TOTAL_BYTES, entry.MAX_ATTACHMENTS], [200 * 1024 * 1024, 5 * 1024 * 1024, 200 * 1024 * 1024, 10]);
    assert.equal(entry.normalizeType(undefined, "thesis.pdf"), "application/pdf");
    const part = Buffer.alloc(3 * 1024 * 1024, 7);
    const { upload } = await appendUploadPart(undefined, 0, part);
    await appendUploadPart(upload, part.length, part);
    const [got] = entry.parseAttachments([{ name: "thesis.pdf", upload }]);
    assert.deepEqual([got!.name, got!.mediaType, got!.bytes.length], ["thesis.pdf", "application/pdf", part.length * 2]);
    assert.throws(() => entry.parseAttachments([{ name: "thesis.pdf", upload }]), /no upload/);
  });
});

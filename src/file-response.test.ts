import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { byteRange, fileResponse } from "./file-response.js";

test("byteRange: one range of bytes, clamped to the file", () => {
  assert.deepEqual(byteRange("bytes=0-9", 100), { start: 0, end: 9 });
  assert.deepEqual(byteRange("bytes=90-", 100), { start: 90, end: 99 });
  assert.deepEqual(byteRange("bytes=90-500", 100), { start: 90, end: 99 });
  assert.deepEqual(byteRange("bytes=-10", 100), { start: 90, end: 99 }, "the last ten");
  assert.deepEqual(byteRange("bytes=-500", 100), { start: 0, end: 99 });
});

test("byteRange: past the end is null, anything it does not read is the whole file", () => {
  assert.equal(byteRange("bytes=100-", 100), null);
  assert.equal(byteRange("bytes=-0", 100), null);
  assert.equal(byteRange("bytes=0-", 0), null);
  assert.equal(byteRange(undefined, 100), undefined);
  assert.equal(byteRange("bytes=0-1,5-6", 100), undefined, "several ranges");
  assert.equal(byteRange("items=0-1", 100), undefined);
  assert.equal(byteRange("bytes=9-2", 100), undefined, "backwards");
  assert.equal(byteRange("bytes=-", 100), undefined);
});

test("fileResponse: the whole file, a range of it, and a resume against another copy", async () => {
  const dir = await mkdtemp(join(tmpdir(), "strut-file-response-"));
  try {
    const file = join(dir, "data.bin");
    await writeFile(file, "0123456789");
    const headers = { "content-type": "application/octet-stream" };

    const whole = await fileResponse({ method: "GET" }, file, headers);
    assert.equal(whole.status, 200);
    assert.equal(whole.headers.get("content-length"), "10");
    assert.equal(whole.headers.get("accept-ranges"), "bytes");
    assert.equal(whole.headers.get("content-type"), "application/octet-stream");
    assert.equal(await whole.text(), "0123456789");
    const etag = whole.headers.get("etag")!;
    assert.match(etag, /^"[^"]+"$/);

    const part = await fileResponse({ method: "GET", range: "bytes=2-5", ifRange: etag }, file, headers);
    assert.equal(part.status, 206);
    assert.equal(part.headers.get("content-range"), "bytes 2-5/10");
    assert.equal(part.headers.get("content-length"), "4");
    assert.equal(await part.text(), "2345");

    const stale = await fileResponse({ method: "GET", range: "bytes=2-5", ifRange: '"another"' }, file, headers);
    assert.equal(stale.status, 200, "the file changed since: all of it again");
    assert.equal(await stale.text(), "0123456789");

    const past = await fileResponse({ method: "GET", range: "bytes=10-" }, file, headers);
    assert.equal(past.status, 416);
    assert.equal(past.headers.get("content-range"), "bytes */10");

    const head = await fileResponse({ method: "HEAD" }, file, headers);
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), "10");
    assert.equal(head.body, null, "a HEAD opens nothing");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("fileResponse: a file over 2 GiB is served, and an empty one, a folder and a missing file answer as they are", async () => {
  const dir = await mkdtemp(join(tmpdir(), "strut-file-response-"));
  try {
    // Sparse: 3 GiB that takes no room on the disk. `readFile` refuses it.
    const big = join(dir, "big.zip");
    await writeFile(big, "");
    const size = 3 * 1024 ** 3;
    await truncate(big, size);
    const head = await fileResponse({ method: "HEAD" }, big, {});
    assert.equal(head.headers.get("content-length"), String(size));
    const tail = await fileResponse({ method: "GET", range: "bytes=-4" }, big, {});
    assert.equal(tail.status, 206);
    assert.equal(tail.headers.get("content-range"), `bytes ${size - 4}-${size - 1}/${size}`);
    assert.equal((await tail.arrayBuffer()).byteLength, 4);
    // Opened whole and let go: nothing is read ahead of the reader.
    const whole = await fileResponse({ method: "GET" }, big, {});
    assert.equal(whole.headers.get("content-length"), String(size));
    await whole.body!.cancel();

    const empty = join(dir, "empty.txt");
    await writeFile(empty, "");
    const none = await fileResponse({ method: "GET" }, empty, {});
    assert.equal(none.status, 200);
    assert.equal(none.headers.get("content-length"), "0");
    assert.equal(await none.text(), "");

    await assert.rejects(fileResponse({ method: "GET" }, dir, {}), { code: "EISDIR" });
    await assert.rejects(fileResponse({ method: "GET" }, join(dir, "nope"), {}), { code: "ENOENT" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

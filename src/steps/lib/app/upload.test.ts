import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { StepContext } from "../../../core.js";
import { ALWAYS_GRANTED } from "../../../apps/tools.js";
import { parseAttachments } from "../../../ai/attachments.js";
import upload from "./upload.js";

const b64 = (s: string) => Buffer.from(s).toString("base64");
const fromPage = { runId: "1", app: { name: "scanner", version: "v1" } } as unknown as StepContext;

describe("app/upload: a large file's parts, from an app's page", () => {
  it("is always granted, never keeps the bytes in a call's log, and runs only from an app's page", async () => {
    assert.ok(ALWAYS_GRANTED.has("app/upload"));
    assert.deepEqual(upload.redact, ["data"]);
    await assert.rejects(upload.run({ at: 0, data: b64("x") }, { runId: "1" } as unknown as StepContext), /only from an app's page/);
  });

  it("parts in order make the file the next call names by its upload", async () => {
    const first = await upload.run({ at: 0, data: b64("chapter one, ") }, fromPage);
    const second = await upload.run({ upload: first.upload, at: first.size, data: b64("chapter two") }, fromPage);
    assert.deepEqual(second, { upload: first.upload, size: 24 });
    const [file] = parseAttachments([{ name: "thesis.txt", upload: first.upload }]);
    assert.equal(file!.bytes.toString(), "chapter one, chapter two");
  });
});

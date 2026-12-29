import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { UPLOAD_REF, type UploadQueueChangedNotification } from "../../kit/src/upload-queue/protocol";
import { KEEP_FAILED_MS, UploadRefused, createHostUploadQueue, createMemoryUploadQueueStore, type HostUploadQueue, type HostUploadQueueOptions, type UploadQueueStore } from "./upload-queue";
import { appendUploadPart, parseAttachments } from "../../src/ai/attachments";
import { uploadsNamed, withUploads } from "../../src/apps/app-calls";

const b64 = (s: string) => Buffer.from(s).toString("base64");
const later = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(what: string, fn: () => boolean | Promise<boolean>): Promise<void> {
  const end = Date.now() + 5000;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error(`timed out waiting until ${what}`);
    await later(5);
  }
}

/** A server as the host's `stepRun` sees it: real staged uploads and a save
 *  that reads them. What it throws, it refused; `offline`, it does not answer. */
function server() {
  const s = {
    offline: false,
    /** Runs before a step answers; may throw. */
    before: async (_type: string, _config: Record<string, unknown>) => {},
    /** Runs after the step did its work: a throw here loses the answer. */
    after: async (_type: string, _config: Record<string, unknown>, _out: unknown) => {},
    parts: [] as number[],
    saved: [] as Array<{ name: string; text: string; config: Record<string, unknown> }>,
    async stepRun(type: string, config: Record<string, unknown>): Promise<unknown> {
      if (s.offline) throw new TypeError("Load failed");
      await s.before(type, config);
      let out: unknown;
      try {
        if (type === "app/upload") {
          out = await appendUploadPart(config["upload"] as string | undefined, config["at"] as number, Buffer.from(config["data"] as string, "base64"));
          s.parts.push(config["at"] as number);
        } else {
          const [file] = parseAttachments(config["files"] as unknown[]);
          s.saved.push({ name: file!.name, text: file!.bytes.toString(), config });
          out = { kept: [file!.name] };
        }
      } catch (err) {
        throw new UploadRefused((err as Error).message);
      }
      await s.after(type, config, out);
      return out;
    },
  };
  return s;
}

const photo = (name: string, text: string, scope = "lease-1") => ({
  scope,
  commitStep: "acme/work/save",
  commitConfig: { lease: scope, files: [UPLOAD_REF] },
  file: { name, mediaType: "text/plain", bytes: b64(text) },
});

describe("the host's upload queue", () => {
  const open: HostUploadQueue[] = [];
  let boxes = 0;
  /** A queue as a page of a box of its own opens it, or of `on`'s. */
  function queue(stepRun: HostUploadQueueOptions["stepRun"], on?: { store: UploadQueueStore; origin: string }, actor = "w1") {
    const box = on ?? { store: createMemoryUploadQueueStore(), origin: `https://box-${++boxes}.example` };
    const events: UploadQueueChangedNotification[] = [];
    const q = createHostUploadQueue({ ...box, app: "tasks", actor, chunkBytes: 4, baseBackoffMs: 2, maxBackoffMs: 10, stepRun, onChanged: (e) => events.push(e) });
    open.push(q);
    return { q, box, events, done: () => events.flatMap((e) => (e.completed ? [e.completed] : [])) };
  }
  afterEach(() => {
    for (const q of open.splice(0)) q.close();
  });
  const statuses = async (q: HostUploadQueue, scope = "lease-1") => (await q.list(scope)).map((i) => i.status);

  it("sends a file in parts, saves it with the app's step, and deletes it from the device", async () => {
    const s = server();
    const { q, box, done } = queue(s.stepRun);
    const item = await q.enqueue({ ...photo("p1.txt", "abcdefghij"), commitConfig: { lease: "lease-1", files: [{ ...UPLOAD_REF, at: 0 }] }, meta: { at: 0 } });
    assert.equal(item.size, 10);
    await until("it is saved", () => done().length === 1);
    assert.deepEqual(s.parts, [0, 4, 8]);
    assert.deepEqual(s.saved.map((f) => f.text), ["abcdefghij"]);
    assert.deepEqual(done()[0], { id: item.id, scope: "lease-1", name: "p1.txt", meta: { at: 0 }, result: { kept: ["p1.txt"] } });
    assert.deepEqual(await q.list("lease-1"), []);
    assert.equal(await box.store.bytes(item.id), undefined);
  });

  it("stores the bytes as an ArrayBuffer, apart from the record: WebKit keeps no Blob in a private session", async () => {
    const s = server();
    s.offline = true;
    const { q, box } = queue(s.stepRun);
    const item = await q.enqueue(photo("p1.txt", "abcd"));
    assert.ok((await box.store.bytes(item.id)) instanceof ArrayBuffer);
    const [record] = await box.store.list(["" + box.origin, "tasks", "w1"].join("\u0000"));
    assert.ok(record && !Object.values(record).some((v) => v instanceof Blob || v instanceof ArrayBuffer));
  });

  it("waits out any time with no signal, in order, and goes on by itself", async () => {
    const s = server();
    s.offline = true;
    let asked = 0;
    const { q, done } = queue((type, config) => (asked++, s.stepRun(type, config)));
    for (const n of [1, 2, 3]) await q.enqueue(photo(`p${n}.txt`, `page ${n}`));
    await until("it was tried many times", () => asked > 15);
    assert.deepEqual(await statuses(q).then((all) => all.filter((x) => x === "failed")), []);
    s.offline = false;
    await until("all are saved", () => done().length === 3);
    assert.deepEqual(s.saved.map((f) => f.name), ["p1.txt", "p2.txt", "p3.txt"]);
  });

  it("a part whose answer was lost is sent again, and the file is whole", async () => {
    const s = server();
    let lost = false;
    s.after = async (type, config) => {
      if (type === "app/upload" && config["at"] === 4 && !lost) {
        lost = true;
        throw new TypeError("Load failed");
      }
    };
    const { q, done } = queue(s.stepRun);
    await q.enqueue(photo("p1.txt", "0123456789"));
    await until("it is saved", () => done().length === 1);
    assert.equal(lost, true);
    assert.deepEqual(s.saved.map((f) => f.text), ["0123456789"]);
  });

  it("starts over when its parts expired on the server, or are not what was sent", async () => {
    for (const spoil of ["expired", "mixed up"]) {
      const s = server();
      let spoiled = false;
      s.after = async (type, config, out) => {
        if (type !== "app/upload" || spoiled) return;
        spoiled = true;
        const { upload, size } = out as { upload: string; size: number };
        if (spoil === "expired") parseAttachments([{ name: "taken.txt", upload }]);
        else await appendUploadPart(upload, size, Buffer.from("XX"));
      };
      const { q, done } = queue(s.stepRun);
      await q.enqueue(photo("p1.txt", "hello-world!"));
      await until(`it is saved (${spoil})`, () => done().length === 1);
      assert.deepEqual(s.saved.map((f) => f.text), ["hello-world!"], spoil);
    }
  });

  it("a refused file fails with its reason at once, the next one goes, and Retry sends it whole", async () => {
    const s = server();
    let over = true;
    let refusals = 0;
    s.before = async (type, config) => {
      if (type !== "app/upload" && config["lease"] === "gone" && over) {
        refusals++;
        throw new UploadRefused("lease_closed: that task is no longer open");
      }
    };
    const { q, done } = queue(s.stepRun);
    await q.enqueue(photo("old.txt", "old page", "gone"));
    await q.enqueue(photo("new.txt", "new page", "lease-2"));
    await until("the next is saved", () => done().length === 1);
    assert.deepEqual(s.saved.map((f) => f.name), ["new.txt"]);
    assert.equal(refusals, 1, "a refusal is not asked again by itself");
    const [failed] = await q.list("gone");
    assert.deepEqual([failed!.status, failed!.error, failed!.uploadedBytes], ["failed", "lease_closed: that task is no longer open", 0]);

    over = false;
    await q.retry("gone");
    await until("it is saved too", () => done().length === 2);
    assert.equal(s.saved[1]!.text, "old page");
  });

  it("a refused file is deleted after a week; one still waiting to be sent is kept", async () => {
    const s = server();
    s.offline = true;
    const { q, box } = queue(s.stepRun);
    const refused = await q.enqueue(photo("refused.txt", "a"));
    const waiting = await q.enqueue(photo("waiting.txt", "b"));
    q.close();
    const createdAt = Date.now() - KEEP_FAILED_MS - 1000;
    await box.store.patch(refused.id, { status: "failed", createdAt });
    await box.store.patch(waiting.id, { createdAt });
    const again = queue(s.stepRun, box);
    await until("the refused one is gone", async () => (await again.q.list("lease-1")).length === 1);
    assert.equal((await again.q.list("lease-1"))[0]!.name, "waiting.txt");
    assert.equal(await box.store.bytes(refused.id), undefined);
  });

  it("closed and opened again, it goes on from the last part the server had, and still shows a preview", async () => {
    const s = server();
    s.after = async () => void (s.offline = true); // The signal drops after the first part.
    const first = queue(s.stepRun);
    const item = await first.q.enqueue({ ...photo("p1.jpg", "12345678"), file: { name: "p1.jpg", mediaType: "image/jpeg", bytes: b64("12345678") } });
    await until("it waits", async () => (await statuses(first.q))[0] === "retrying");
    first.q.close();

    const second = queue(s.stepRun, first.box);
    assert.match((await second.q.preview("lease-1", item.id))!, /^data:image\/jpeg;base64,/);
    s.after = async () => {};
    s.offline = false;
    await until("it is saved", () => second.done().length === 1);
    assert.deepEqual(s.parts, [0, 4], "no part is sent twice");
    assert.equal(s.saved[0]!.text, "12345678");
  });

  it("open in two tabs, each file is sent once, and the other tab sees it gone", async () => {
    const s = server();
    s.before = () => later(Math.random() * 4);
    const a = queue(s.stepRun);
    const b = queue(s.stepRun, a.box);
    await b.q.list("lease-1");
    for (const n of [1, 2, 3, 4]) await (n % 2 ? a : b).q.enqueue(photo(`p${n}.txt`, `the text of page ${n}`));
    await until("both tabs are empty", () => [a, b].every((t) => t.events.at(-1)?.items.length === 0));
    assert.deepEqual(s.saved.map((f) => f.text).sort(), [1, 2, 3, 4].map((n) => `the text of page ${n}`));
  });

  it("remove and clear stop the file being sent and delete it, leaving other scopes alone", async () => {
    const s = server();
    let sending = false;
    let stopped = false;
    const { q, box, done } = queue((type, config, signal) => {
      if (config["at"] !== 4 || stopped) return s.stepRun(type, config);
      sending = true;
      return new Promise((_ok, fail) => signal!.addEventListener("abort", () => ((stopped = true), fail(signal!.reason))));
    });
    const blurry = await q.enqueue(photo("blurry.txt", "abcdef"));
    await q.enqueue(photo("a.txt", "aa", "lease-2"));
    await q.enqueue(photo("b.txt", "bb", "lease-2"));
    await q.enqueue(photo("c.txt", "cc", "lease-3"));
    await until("a part is on its way", () => sending);
    assert.equal(await q.remove("lease-2", blurry.id), false, "not that scope's");
    assert.equal(await q.clear("lease-2"), 2);
    assert.equal(await q.remove("lease-1", blurry.id), true);
    assert.equal(stopped, true);
    assert.equal(await box.store.bytes(blurry.id), undefined);
    await until("the one left is saved", () => done().length === 1);
    assert.deepEqual(s.saved.map((f) => f.name), ["c.txt"]);
  });

  it("each person has their own queue: signing in switches to it, and the other's waits for them", async () => {
    const s = server();
    s.offline = true;
    const { q, box, done } = queue(s.stepRun, undefined, "");
    q.setActor("kim");
    await q.enqueue(photo("kim.txt", "of kim"));
    q.setActor("lee");
    assert.deepEqual(await q.list("lease-1"), []);
    s.offline = false;
    await q.enqueue(photo("lee.txt", "of lee"));
    await until("lee's is saved", () => done().length === 1);
    assert.deepEqual(s.saved.map((f) => f.name), ["lee.txt"], "kim's is never sent as lee");
    q.close();

    const kim = queue(s.stepRun, box, "kim");
    await until("kim's is saved once kim is back", () => kim.done().length === 1);
    assert.equal(s.saved[1]!.text, "of kim");
  });

  it("a page of another server's app: the file its step names is the one its relay carries over", async () => {
    const s = server();
    const { q, done } = queue(s.stepRun);
    await q.enqueue({ ...photo("scan.txt", "payload"), commitConfig: { lease: "lease-1", files: [{ ...UPLOAD_REF, at: 1 }] } });
    await until("it is saved", () => done().length === 1);
    const config = s.saved[0]!.config;
    const [here] = [...uploadsNamed(config).keys()];
    assert.deepEqual(withUploads(config, new Map([[here!, "there"]])), { lease: "lease-1", files: [{ at: 1, name: "scan.txt", mediaType: "text/plain", upload: "there" }] });
  });
});

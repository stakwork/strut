/**
 * AN APP'S SHARED DATA (./shared-data.ts): where it is kept, on fakes; then
 * over real HTTP, a STADEUM that keeps an app, a MAC that downloaded it and
 * runs it itself (`sharedData: "home"`), and an OFFICE that follows it with no
 * setting, so its data is its own.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { secp256k1 } from "@noble/curves/secp256k1";
import { UPLOAD_PART_BYTES } from "../ai/attachments.js";
import { linkChallenge } from "../auth.js";
import { mediaOf, type StepContext } from "../core.js";
import { createStrut, type Strut } from "../createStrut.js";
import { JOB_FILE_PART_BYTES, jobRoot } from "../jobs.js";
import { runSingleStep } from "../run-step.js";
import { buildRegistryTools } from "../steps/core/agent.js";
import { MemoryRunStore } from "../store.js";
import { kitForTests } from "../test-util/app-kit.js";
import { lnSign } from "../test-util/public-door.js";
import { WorkspaceManager } from "../workspace.js";
import type { AppDatabases } from "./data.js";
import type { AppManifest } from "./manifest.js";
import { LIVE_THERE_MS, createSharedData, sharedDataMode, type SharedDataDeps } from "./shared-data.js";

const APP = "acme/film/creator";

describe("where an app's shared data is kept", () => {
  /** A linked server that has the app at `state.live`, and what its `/mcp` was asked. */
  function linked() {
    const state = { live: "v3" as string | undefined, down: 0, status: 200, answer: { rows: [1] } as unknown, error: undefined as string | undefined, gone: "", listed: 0, asked: [] as Array<{ person?: string; app: string; type: string; config: unknown }> };
    let t = 1_000;
    const manifests: Record<string, { version: string; manifest: AppManifest; package?: string }> = {
      [APP]: { version: "v5", manifest: { data: { shared: true } } as AppManifest, package: "acme/film" },
      "acme/film/plain": { version: "v1", manifest: {} as AppManifest, package: "acme/film" },
      mine: { version: "v1", manifest: { data: { shared: true } } as AppManifest },
      "zip/film/creator": { version: "v1", manifest: { data: { shared: true } } as AppManifest, package: "zip/film" },
    };
    const peers: SharedDataDeps["peers"] = (person) => ({
      list: async () => (state.gone === "link" ? [] : [{ id: "acme", baseUrl: "https://acme.example", label: "Acme" }]),
      async fetch(_peer, path, init) {
        if (state.down > 0) {
          state.down--;
          throw new Error("fetch failed");
        }
        if (state.status !== 200) return new Response("no", { status: state.status });
        if (path === "/apps") {
          state.listed++;
          return Response.json({ apps: state.live ? [{ name: APP, activeVersion: state.live }] : [] });
        }
        if (path === "/mcp") {
          const { arguments: a } = JSON.parse(String(init?.body)).params;
          state.asked.push({ ...(person ? { person } : {}), app: a.app, type: a.type, config: a.config });
          const error = state.live && !a.app.includes(`@${state.live}.`) ? `step_run: no app ${APP} on this strut server` : state.error;
          return Response.json({ result: { isError: !!error, content: [{ text: JSON.stringify(error ? { error } : state.answer) }] } });
        }
        const version = /\/(v\d+)\/files/.exec(path)![1];
        return path.includes("/dist/") ? new Response(`<meta name="strut-app-token" content="app:${APP}@${version}.sig">`) : Response.json({ files: [], token: "T" });
      },
    });
    const shared = createSharedData({ manifestOf: async (n) => manifests[n] ?? null, followedFrom: async (pkg) => (pkg === "acme/film" ? "acme" : undefined), peers, now: () => t });
    return { state, shared, later: (ms: number) => (t += ms) };
  }

  it("on the server a followed app came from; here for one made here or added from a zip, one that does not say so, and a draft", async () => {
    const { shared } = linked();
    assert.equal(await shared.home({ name: APP }), "acme");
    assert.equal(await shared.home({ name: APP, version: "v5" }), "acme");
    assert.equal(await shared.home({ name: APP, version: "v4" }), "acme", "a page still open on an older version");
    assert.equal(await shared.home({ name: APP, version: "v6" }), undefined, "a draft, not live yet");
    assert.equal(await shared.home({ name: APP, version: "preview-0123456789ab" }), undefined);
    for (const name of ["acme/film/plain", "mine", "zip/film/creator", "nobody"]) assert.equal(await shared.home({ name }), undefined, name);
    assert.equal(await shared.call({ name: "mine" }, "sqlite/query", {}), undefined);
    assert.deepEqual([sharedDataMode("home"), sharedDataMode("here"), sharedDataMode(undefined)], ["home", undefined, undefined]);
  });

  it("a job's app is the longest name its id begins with", async () => {
    const { shared } = linked();
    assert.equal(await shared.appOfJob(`app/${APP}/library`), APP);
    assert.equal(await shared.appOfJob(`app/${APP}/bo/library`), APP);
    assert.equal(await shared.appOfJob(`app/${APP}/`), APP, "a listing's prefix");
    for (const id of ["library", "app/unknown/library", APP]) assert.equal(await shared.appOfJob(id), undefined, id);
  });

  it("calls the version they have live, read once a minute, as the person who asked; one that went meanwhile is read again", async () => {
    const { state, shared, later } = linked();
    assert.deepEqual(await shared.call({ name: APP, version: "v5" }, "sqlite/query", { sql: "select 1" }, "bo"), { output: { rows: [1] } });
    await shared.call({ name: APP }, "sqlite/query", { sql: "select 2" }, "bo");
    await shared.call({ name: APP }, "sqlite/query", { sql: "select 3" }, "ann");
    assert.deepEqual(state.asked.map((a) => [a.person, a.app, a.type]), [["bo", `app:${APP}@v3.sig`, "sqlite/query"], ["bo", `app:${APP}@v3.sig`, "sqlite/query"], ["ann", `app:${APP}@v3.sig`, "sqlite/query"]]);
    assert.equal(state.listed, 2, "once a person");
    state.live = "v4";
    assert.deepEqual(await shared.call({ name: APP }, "sqlite/query", {}, "bo"), { output: { rows: [1] } });
    assert.equal(state.asked.at(-1)!.app, `app:${APP}@v4.sig`);
    later(LIVE_THERE_MS);
    await shared.call({ name: APP }, "sqlite/query", {}, "bo");
    assert.equal(state.listed, 4);
  });

  it("says what is wrong: no answer, no link, no app there, a table only the change here has", async () => {
    const { state, shared, later } = linked();
    const call = (type = "sqlite/exec") => shared.call({ name: APP }, type, {}, "bo");
    await call();
    state.down = 1;
    await assert.rejects(call(), /^Error: Can't reach Acme$/);
    assert.equal(state.asked.length, 1, "a write is never sent twice");
    state.down = 1;
    assert.ok(await call("sqlite/query"), "a read is asked once more");
    state.down = 2;
    await assert.rejects(call("sqlite/query"), /^Error: Can't reach Acme$/);
    state.status = 401;
    await assert.rejects(call(), /^Error: Link Acme again to see this app's data$/);
    state.status = 200;
    state.gone = "link";
    await assert.rejects(call(), /^Error: Link acme again to see this app's data$/);
    state.gone = "";
    state.error = "no such table: scenes";
    await assert.rejects(call(), /no such table: scenes \(on Acme, which runs its own version of this app/);
    state.error = 'step_run refused: "sqlite/exec" is not granted';
    await assert.rejects(call(), /^Error: step_run refused: "sqlite\/exec" is not granted$/);
    state.live = undefined;
    later(LIVE_THERE_MS);
    await assert.rejects(call(), /^Error: Ask an admin to add this app to Acme$/);
  });
});

const KEY = "shared-api-key";
const auth = { authorization: `Bearer ${KEY}` };
const json = (body: unknown, method = "POST", extra: Record<string, string> = {}) => ({ method, headers: { ...auth, "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
const FILES: Record<string, string> = {
  "app.yaml": "title: Films\ndata: { shared: true }\ngrants:\n  sqlite: true\n  steps: [job/upload, job/delete-upload, job/list, job/get, job/read, job/file]\n",
  "db/001_films.sql": "create table films (name text primary key, by text);",
  "src/App.tsx": "export default function App() { return <p>Films</p>; }\n",
};

describe("an app downloaded from a Stadeum, its data on the Stadeum", () => {
  const saved: Record<string, string | undefined> = {};
  let root: string;
  let stadeum: Strut;
  let mac: Strut;
  let office: Strut;
  let n = 0;
  type Page = (type: string, config: object) => Promise<any>;
  let bo: Page;
  let ann: Page;

  const boot = async (dir: string, more: object = {}) =>
    createStrut({ workspace: new WorkspaceManager(join(root, dir)), store: new MemoryRunStore(), dataDir: join(root, dir, "data"), kit: await kitForTests(), serveUi: false, scheduler: false, enableChat: false, enableMcp: true, systemWorkflows: false, browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false, job: false, orchestrator: false, builder: false, views: false, concepts: false, stt: false, subscriptionPoll: false, ...more });
  const ctxOf = (strut: Strut, who: string): StepContext => ({ runId: "r1", path: "orchestrator/turn", scope: {}, input: undefined, emit: async () => undefined, services: strut.services, registry: strut.getRegistry(), job: "j1", actor: who, principal: who });
  /** An agent asks for `step` and an admin says yes. */
  const accepted = async (strut: Strut, who: string, step: string, input: object) => {
    const name = step.replace("/", "_");
    const tool = buildRegistryTools([step], strut.getRegistry(), ctxOf(strut, who), (d: unknown) => d, { approve: new Set([step]), session: "s1" })[name] as { execute(i: unknown, o: object): Promise<{ proposal?: string }> };
    const asked = await tool.execute(input, { strutToolPath: `orchestrator/turn/00${++n}-${name}` });
    const done = (await (await strut.app.request(`/proposals/${asked.proposal}/decide`, json({ action: "accept" }, "POST", { "x-strut-actor": "evan" }))).json()) as { status: string };
    assert.equal(done.status, "applied", JSON.stringify(done));
  };
  /** The app's page open on `strut`, as `who`: its one tool. */
  const page = async (strut: Strut, who: string, name = APP): Promise<Page> => {
    const as = { headers: { ...auth, "x-strut-actor": who } };
    const at = `/apps/${encodeURIComponent(name)}/${(await strut.apps.manifestOf(name))!.version}/files`;
    const { token } = (await (await strut.app.request(at, as)).json()) as { token: string };
    const id = /name="strut-app-token" content="([^"]*)"/.exec(await (await strut.app.request(`${at}/dist/index.html?t=${encodeURIComponent(token)}`, as)).text())![1];
    return async (type, config) => {
      const text = await (await strut.app.request("/mcp", json({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "step_run", arguments: { app: id, type, config } } }, "POST", { "x-strut-actor": who, accept: "application/json, text/event-stream" }))).text();
      const { result } = JSON.parse(text.split("\n").find((l) => l.startsWith("data: "))?.slice(6) ?? text);
      const out = JSON.parse(result.content[0].text);
      if (result.isError) throw new Error(out.error);
      return out;
    };
  };
  /** A step run on the Mac by something other than a page. */
  const onMac = (type: string, config: Record<string, unknown>, more: object = {}) => runSingleStep(type, mac.getRegistry(), mac.services, { config, actor: "bo", principal: "bo", ...more });
  const films = async (ask: Page) => (await ask("sqlite/query", { sql: "select name, by from films order by name" })).rows;
  const FILMS = "select name from films order by name";

  before(async () => {
    for (const k of ["STRUT_API_KEY", "STRUT_PEER_KEY", "STRUT_SECRET_KEY"]) saved[k] = process.env[k];
    Object.assign(process.env, { STRUT_API_KEY: KEY, STRUT_PEER_KEY: "shared-peer-key", STRUT_SECRET_KEY: "shared-secret" });
    root = await mkdtemp(join(tmpdir(), "strut-shared-"));
    [stadeum, mac, office] = await Promise.all([boot("stadeum"), boot("mac", { sharedData: "home" }), boot("office")]);
    const url = `http://127.0.0.1:${await stadeum.listen(0, "127.0.0.1")}`;
    await stadeum.app.request("/publisher", json({ name: "acme", membersPush: "on" }, "PUT"));
    const made = await stadeum.app.request("/apps", json({ name: APP, files: FILES }));
    assert.equal(made.status, 201, await made.text());
    await accepted(stadeum, "evan", "package/commit", { package: "acme/film", message: "Films" });
    // As Peel links a Mac: the record's token is the one its link was given, the person's own there.
    const link = async (strut: Strut, who: string) => {
      const key = secp256k1.utils.randomPrivateKey();
      const { challenge } = linkChallenge({ host: new URL(url).hostname, actor: who })!;
      const linked = await fetch(`${url}/people/link`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ challenge, key: Buffer.from(secp256k1.getPublicKey(key, true)).toString("hex"), sig: Buffer.from(lnSign(key, challenge)).toString("hex") }) });
      assert.equal(linked.status, 200, await linked.clone().text());
      const { token } = (await linked.json()) as { token: string };
      // What Peel's Run on this Mac goes by.
      const { apps } = (await (await fetch(`${url}/apps`, { headers: { authorization: `Bearer ${token}` } })).json()) as { apps: Array<{ name: string; shared?: boolean }> };
      assert.deepEqual(apps.filter((a) => a.shared).map((a) => a.name), [APP]);
      assert.equal((await strut.app.request("/peers/acme", json({ baseUrl: url, token, label: "Acme" }, "PUT"))).status, 200);
      await accepted(strut, who, "package/follow", { from: "acme", package: "acme/film" });
    };
    await Promise.all([link(mac, "bo"), link(office, "cy")]);
    [bo, ann] = await Promise.all([page(mac, "bo"), page(stadeum, "ann")]);
  });
  after(async () => {
    await Promise.all([mac?.close(), office?.close(), stadeum?.close()]);
    await rm(root, { recursive: true, force: true });
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  /** The Mac's own tables, which a draft uses: nothing of the live app is ever in them. */
  const macsOwn = async () => ((await onMac("sqlite/query", { sql: FILMS }, { app: { name: APP, version: "preview-0123456789ab" } })).output as { rows: Array<{ name: string }> }).rows.map((r) => r.name);

  it("a film saved from the Mac's page is on the Stadeum, under the person's name there, and a teammate's shows on the Mac", async () => {
    assert.deepEqual(await bo("sqlite/exec", { sql: "insert into films values (:name, :actor)", params: { name: "Baklava" } }).then((r) => r.changes), 1);
    await ann("sqlite/batch", { statements: [{ sql: "insert into films values (:name, :actor)", params: { name: "Relay" } }] });
    const both = [{ name: "Baklava", by: "bo" }, { name: "Relay", by: "ann" }];
    assert.deepEqual(await films(ann), both);
    assert.deepEqual(await films(bo), both);
    assert.deepEqual(await macsOwn(), []);
    await assert.rejects(bo("sqlite/query", { sql: "select * from films", app: "other" }), /names a database/);
  });

  it("a recording goes there in parts and comes back the same; the Mac keeps no copy", async () => {
    const take = Buffer.alloc(UPLOAD_PART_BYTES + 5).map((_, i) => (i * 7) % 251);
    let upload: string | undefined;
    for (let at = 0; at < take.length; at += UPLOAD_PART_BYTES) upload = (await bo("app/upload", { ...(upload ? { upload } : {}), at, data: take.subarray(at, at + UPLOAD_PART_BYTES).toString("base64") })).upload;
    const kept = await bo("job/upload", { job: "library", name: "take.mov", mediaType: "video/quicktime", upload });
    assert.deepEqual([kept.job, kept.path, kept.size], [`app/${APP}/library`, "uploads/take.mov", take.length]);
    const parts: Buffer[] = [];
    for (let at = 0; at < take.length; at += JOB_FILE_PART_BYTES) parts.push(Buffer.from((await bo("job/file", { job: "library", path: kept.path, at })).data, "base64"));
    assert.ok(Buffer.concat(parts).equals(take));
    const folder = (dir: string) => jobRoot(join(root, dir, "data"), `app/${APP}/library`);
    assert.deepEqual([existsSync(folder("stadeum")), existsSync(folder("mac"))], [true, false]);

    const job = await bo("job/get", { job: "library" });
    assert.ok(JSON.stringify(job.files).includes("take.mov"));
    assert.equal(job.dir, undefined, "a folder of the Stadeum's is no path here");
    assert.deepEqual((await bo("job/list", {})).jobs.map((j: { job: string }) => j.job), [`app/${APP}/library`]);
    assert.equal((await bo("job/delete-upload", { job: "library", path: kept.path })).removed, true);
    await assert.rejects(ann("job/file", { job: "library", path: kept.path }), /No file/);
  });

  it("a run the app started and an agent that names it reach the same data; a run's own job stays on the Mac", async () => {
    const app = { name: APP, version: (await mac.apps.manifestOf(APP))!.version };
    assert.equal((await onMac("sqlite/exec", { sql: "insert into films values ('Notes', :actor)" }, { app })).status, "success");
    const named = await onMac("sqlite/query", { app: APP, sql: FILMS });
    assert.deepEqual((named.output as { rows: unknown[] }).rows, [{ name: "Baklava" }, { name: "Notes" }, { name: "Relay" }]);

    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const job = `app/${APP}/library`;
    await onMac("job/upload", { job, name: "still.png", data: png.toString("base64") });
    const seen = (await onMac("job/read", { job, path: "uploads/still.png" })).output;
    assert.ok(Buffer.from(mediaOf(seen)![0]!.data as Uint8Array).equals(png), "shown to the model");

    // A run's file over 10 MB goes in parts, as a page's does.
    const film = Buffer.alloc(UPLOAD_PART_BYTES + 9, 3);
    const part = async (at: number, upload?: string) => ((await onMac("app/upload", { ...(upload ? { upload } : {}), at, data: film.subarray(at, at + UPLOAD_PART_BYTES).toString("base64") }, { app })).output as { upload: string }).upload;
    const sent = await onMac("job/upload", { job, name: "film.mp4", upload: await part(UPLOAD_PART_BYTES, await part(0)) }, { app });
    assert.equal((sent.output as { size: number }).size, film.length, JSON.stringify(sent.error));
    assert.ok(existsSync(join(jobRoot(join(root, "stadeum", "data"), job), "uploads", "film.mp4")));

    const own = `app/${APP}/edit-1`;
    assert.equal((await onMac("job/upload", { job: own, name: "a.txt", data: "aGk=" }, { job: own })).status, "success");
    assert.ok(existsSync(join(jobRoot(join(root, "mac", "data"), own), "uploads", "a.txt")));
    assert.ok(!existsSync(jobRoot(join(root, "stadeum", "data"), own)));
  });

  it("a draft has tables of its own on the Mac; the file opened by hand and its download are refused", async () => {
    const draft = { app: { name: APP, version: "preview-0123456789ab" } };
    assert.equal((await onMac("sqlite/exec", { sql: "insert into films values ('Trying', null)" }, draft)).status, "success");
    assert.deepEqual(await macsOwn(), ["Trying"]);
    assert.ok(!(await films(ann)).some((f: { name: string }) => f.name === "Trying"));
    await assert.rejects((mac.services as { appDb: AppDatabases }).appDb.open(APP), /keeps its data on acme: use sqlite\/query/);
    const data = await mac.app.request(`/apps/${encodeURIComponent(APP)}/data`, { headers: auth });
    assert.deepEqual([data.status, await data.json()], [409, { error: `App "${APP}" keeps its data on acme: download it there` }]);
  });

  it("an app made on the Mac, and a strut without the setting, keep their own", async () => {
    assert.equal((await mac.app.request("/apps", json({ name: "notes", files: FILES }))).status, 201);
    const notes = await page(mac, "bo", "notes");
    await notes("sqlite/exec", { sql: "insert into films values ('Mine', :actor)" });
    assert.deepEqual(await films(notes), [{ name: "Mine", by: "bo" }]);
    assert.deepEqual(await films(await page(office, "cy")), []);
  });

  it("the Stadeum gone, a save fails and nothing is kept on the Mac; unlinked, the person is told", async () => {
    await stadeum.close();
    await assert.rejects(bo("sqlite/exec", { sql: "insert into films values ('Lost', :actor)" }), /^Error: Can't reach Acme$/);
    await assert.rejects(films(bo), /^Error: Can't reach Acme$/);
    assert.deepEqual(await macsOwn(), ["Trying"]);
    assert.equal((await mac.app.request("/peers/acme", { method: "DELETE", headers: auth })).status, 200);
    await assert.rejects(films(bo), /^Error: Link acme again to see this app's data$/);
  });
});

import { teardownDom, useActEnvironment } from "./test-dom.js";
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { StrutProvider } from "./provider.js";
import { LiveVideo, useLiveVideo, type UseLiveVideo } from "./live-video-hooks.js";
import type { LiveVideoClient } from "./live-video/client.js";
import type { LiveVideoMountParams, LiveVideoRect, LiveVideoStatus } from "./live-video/protocol.js";

after(teardownDom);
useActEnvironment();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A host that draws live video: what the page asked of it, and a way to report a status. */
function fakeHost(available = true) {
  const calls: Array<["mount", LiveVideoMountParams] | ["move", string, LiveVideoRect, boolean | undefined] | ["unmount", string]> = [];
  const listeners = new Map<string, (s: LiveVideoStatus) => void>();
  const client: LiveVideoClient = {
    available: () => available,
    mount: async (p) => void calls.push(["mount", p]),
    move: async (id, rect, visible) => void calls.push(["move", id, rect, visible]),
    unmount: async (id) => void calls.push(["unmount", id]),
    watch: (id, l) => (listeners.set(id, l), () => listeners.delete(id)),
  };
  return { client, calls, report: (s: Omit<LiveVideoStatus, "id">) => [...listeners.entries()].forEach(([id, l]) => l({ id, ...s })) };
}

let box: LiveVideoRect = { left: 0, top: 0, width: 320, height: 180 };
HTMLElement.prototype.getBoundingClientRect = function () {
  return { ...box, x: box.left, y: box.top, right: box.left + box.width, bottom: box.top + box.height, toJSON() {} } as DOMRect;
};

async function render(client: LiveVideoClient, el: ReturnType<typeof createElement>) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(StrutProvider, { client: {} as never, liveVideo: client }, el)));
  return { host, root };
}

describe("<LiveVideo /> and useLiveVideo", () => {
  it("asks the host to draw the room over its spot, follows the spot, hears its status and lets the room go", async () => {
    const h = fakeHost();
    const statuses: LiveVideoStatus[] = [];
    const placeholder = createElement("span", { id: "wait" }, "Waiting for video");
    const { host, root } = await render(h.client, createElement(LiveVideo, { url: "wss://rooms.example", token: "t1", placeholder, onStatus: (s) => statuses.push(s) }));
    const [verb, mounted] = h.calls[0]! as ["mount", LiveVideoMountParams];
    assert.equal(verb, "mount");
    assert.deepEqual({ ...mounted, id: "x" }, { id: "x", url: "wss://rooms.example", token: "t1", rect: box, fit: "cover", visible: true });
    assert.ok(host.querySelector("#wait"), "the placeholder shows until a video does");

    // The spot moves (a sibling grew): the host hears where it went.
    box = { ...box, top: 120 };
    await act(async () => { await sleep(60); });
    assert.deepEqual(h.calls.at(-1), ["move", mounted.id, box, true]);
    const moves = h.calls.length;
    await act(async () => { await sleep(60); });
    assert.equal(h.calls.length, moves, "nothing sent while the spot stays put");

    await act(async () => h.report({ state: "connected", hasVideo: true, width: 640, height: 360 }));
    assert.equal(host.querySelector("#wait"), null, "the video is the host's: the placeholder goes");
    assert.equal(host.querySelector("[data-live-video]")?.getAttribute("data-live-video"), "connected");
    assert.deepEqual(statuses.at(-1), { id: mounted.id, state: "connected", hasVideo: true, width: 640, height: 360 });

    await act(async () => root.unmount());
    assert.deepEqual(h.calls.at(-1), ["unmount", mounted.id]);
  });

  it("a new token joins again; where the host draws none, nothing is asked and the placeholder stays", async () => {
    const h = fakeHost();
    const { root } = await render(h.client, createElement(LiveVideo, { url: "wss://rooms.example", token: "t1" }));
    await act(async () => root.render(createElement(StrutProvider, { client: {} as never, liveVideo: h.client }, createElement(LiveVideo, { url: "wss://rooms.example", token: "t2" }))));
    const verbs = h.calls.map((c) => c[0]).filter((v) => v !== "move");
    assert.deepEqual(verbs, ["mount", "unmount", "mount"]);
    assert.equal((h.calls.at(-1) as ["mount", LiveVideoMountParams])[1].token, "t2");
    await act(async () => root.unmount());

    const none = fakeHost(false);
    let seen: UseLiveVideo | undefined;
    const Probe = () => ((seen = useLiveVideo()), createElement(LiveVideo, { url: "wss://rooms.example", token: "t", placeholder: createElement("i", { id: "off" }) }));
    const off = await render(none.client, createElement(Probe));
    assert.equal(seen?.available, false);
    assert.deepEqual(none.calls, []);
    assert.ok(off.host.querySelector("#off"));
    await act(async () => off.root.unmount());
  });
});

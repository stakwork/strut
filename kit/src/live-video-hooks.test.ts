import { teardownDom, useActEnvironment } from "./test-dom.js";
import { after, afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import {
  LIVE_VIDEO_URL_ERROR, LiveVideo, connectHostsOf, liveVideoAvailable, liveVideoUrlAllowed, stateOfConnection, useLiveVideo,
  type LiveVideoStatus, type UseLiveVideo,
} from "./live-video-hooks.js";

after(teardownDom);
useActEnvironment();

/** The CSP every app's build writes, and a live-video app's (src/apps/build.ts `cspFor`). */
const CLOSED = "default-src 'none'; script-src 'unsafe-inline'; connect-src data: blob:; base-uri 'none'";
const LIVE = "default-src 'none'; script-src 'unsafe-inline'; connect-src data: blob: https://rooms.example wss://rooms.example; base-uri 'none'";

function policies(...contents: string[]) {
  for (const m of document.querySelectorAll("meta[http-equiv]")) m.remove();
  for (const content of contents) {
    const m = document.createElement("meta");
    m.setAttribute("http-equiv", "Content-Security-Policy");
    m.setAttribute("content", content);
    document.head.appendChild(m);
  }
}

const g = globalThis as { RTCPeerConnection?: unknown };
const withWebRTC = () => void (g.RTCPeerConnection = function RTCPeerConnection() {});
afterEach(() => {
  delete g.RTCPeerConnection;
  policies();
});

describe("live video in the page", () => {
  it("reads the hosts the document may connect to from every policy it carries", () => {
    assert.equal(connectHostsOf(undefined), null);
    policies();
    assert.equal(connectHostsOf(document), null, "no policy: nothing stops a connection");
    policies(LIVE);
    assert.deepEqual(connectHostsOf(document), ["https://rooms.example"]);
    policies(CLOSED, LIVE);
    assert.deepEqual(connectHostsOf(document), [], "a stranger's page, under a host's stricter policy first: none");
    policies("default-src 'none'");
    assert.deepEqual(connectHostsOf(document), [], "no connect-src: default-src 'none' holds");
  });

  it("is available where the browser has WebRTC and the document may connect to a host; joins only a wss: URL under one", () => {
    policies(LIVE);
    assert.equal(liveVideoAvailable(), false, "no WebRTC");
    withWebRTC();
    assert.equal(liveVideoAvailable(), true);
    assert.equal(liveVideoUrlAllowed("wss://rooms.example"), true);
    assert.equal(liveVideoUrlAllowed("wss://rooms.example/rtc"), true);
    assert.equal(liveVideoUrlAllowed("wss://elsewhere.example"), false);
    assert.equal(liveVideoUrlAllowed("https://rooms.example"), false, "a room's server is wss:");
    assert.equal(liveVideoUrlAllowed("wss://me:pw@rooms.example"), false, "no credentials in the URL");
    policies(CLOSED);
    assert.equal(liveVideoAvailable(), false, "an app that does not declare live-video connects nowhere");
  });

  it("refuses a room on an undeclared host without joining, and shows its placeholder", async () => {
    policies(LIVE);
    withWebRTC();
    const statuses: LiveVideoStatus[] = [];
    let seen: UseLiveVideo | undefined;
    const Probe = () => (
      (seen = useLiveVideo()),
      createElement(
        LiveVideo,
        { url: "wss://elsewhere.example", token: "t", placeholder: createElement("i", { id: "wait" }), onStatus: (s) => statuses.push(s) },
        createElement("b", { id: "over" }, "Mower 3"),
      )
    );
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(Probe)));
    assert.equal(seen?.available, true);
    assert.deepEqual(statuses, [{ state: "error", hasVideo: false, error: LIVE_VIDEO_URL_ERROR }]);
    assert.equal(host.querySelector("[data-live-video]")?.getAttribute("data-live-video"), "error");
    assert.ok(host.querySelector("#wait"), "the placeholder shows while no video does");
    assert.ok(host.querySelector("#over"), "what the page draws over its video");
    assert.equal((host.querySelector("video") as HTMLVideoElement).muted, true, "video only");
    await act(async () => root.unmount());
  });

  it("says why where the browser has no WebRTC", async () => {
    policies(LIVE);
    const statuses: LiveVideoStatus[] = [];
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => root.render(createElement(LiveVideo, { url: "wss://rooms.example", token: "t", onStatus: (s) => statuses.push(s) })));
    assert.deepEqual(statuses, [{ state: "error", hasVideo: false, error: "this browser has no WebRTC" }]);
    await act(async () => root.unmount());
  });

  it("names LiveKit's connection states as the page hears them", () => {
    assert.equal(stateOfConnection("connected"), "connected");
    assert.equal(stateOfConnection("connecting"), "connecting");
    assert.equal(stateOfConnection("reconnecting"), "reconnecting");
    assert.equal(stateOfConnection("signalReconnecting"), "reconnecting");
    assert.equal(stateOfConnection("disconnected"), "disconnected");
  });
});

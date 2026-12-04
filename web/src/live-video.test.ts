import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mountSpot, moveSpot, roomKey, spotDrawn, stateOfConnection, unmountSpot, webrtcOf, type LiveVideoSpots } from "./live-video";
import type { LiveVideoSpot } from "../../kit/src/live-video/protocol";

const spot = (id: string, over: Partial<LiveVideoSpot> = {}): LiveVideoSpot => ({
  id, url: "wss://rooms.example", token: "t", rect: { left: 0, top: 0, width: 320, height: 180 }, fit: "cover", visible: true, ...over,
});

/** The host's side of live video (components/LiveVideoLayer.tsx draws
 *  these): the spots a page holds, and when a room is joined again. */
describe("the host's live video spots", () => {
  it("mounts, replaces, moves and unmounts a page's spots", () => {
    let s: LiveVideoSpots = {};
    s = mountSpot(s, spot("a"));
    s = mountSpot(s, spot("b"));
    assert.deepEqual(Object.keys(s), ["a", "b"]);
    s = mountSpot(s, spot("a", { token: "t2" }));
    assert.equal(s["a"]!.token, "t2", "the same id again replaces its room");
    const moved = moveSpot(s, { id: "a", rect: { left: 5, top: 6, width: 7, height: 8 } });
    assert.deepEqual(moved["a"]!.rect, { left: 5, top: 6, width: 7, height: 8 });
    assert.equal(moved["a"]!.visible, true, "a move without visible keeps it");
    assert.equal(moveSpot(moved, { id: "a", rect: moved["a"]!.rect, visible: false })["a"]!.visible, false);
    assert.equal(moveSpot(s, { id: "nope", rect: s["a"]!.rect }), s, "an unknown spot changes nothing");
    assert.deepEqual(Object.keys(unmountSpot(s, "a")), ["b"]);
    assert.equal(unmountSpot(s, "nope"), s);
  });

  it("refuses a spot past the most a page may show, but replaces one at the limit", () => {
    let s: LiveVideoSpots = {};
    for (const id of ["a", "b"]) s = mountSpot(s, spot(id), 2);
    assert.throws(() => mountSpot(s, spot("c"), 2), /at most 2 live videos/);
    assert.doesNotThrow(() => mountSpot(s, spot("b", { token: "new" }), 2));
  });

  it("draws a spot only when shown with an area, and joins again only for a new server or token", () => {
    assert.equal(spotDrawn(spot("a")), true);
    assert.equal(spotDrawn(spot("a", { visible: false })), false);
    assert.equal(spotDrawn(spot("a", { rect: { left: 0, top: 0, width: 0, height: 10 } })), false);
    assert.equal(roomKey(spot("a")), roomKey(spot("a", { rect: { left: 9, top: 9, width: 9, height: 9 }, fit: "contain" })));
    assert.notEqual(roomKey(spot("a")), roomKey(spot("a", { token: "t2" })));
    assert.notEqual(roomKey(spot("a")), roomKey(spot("a", { url: "wss://other.example" })));
  });

  it("says LiveKit's connection states as the page hears them, and needs WebRTC", () => {
    assert.deepEqual(["connected", "connecting", "reconnecting", "signalReconnecting", "disconnected"].map(stateOfConnection), ["connected", "connecting", "reconnecting", "reconnecting", "disconnected"]);
    assert.equal(webrtcOf({ RTCPeerConnection: function () {} }), true);
    assert.equal(webrtcOf({}), false);
    assert.equal(webrtcOf(undefined), false);
  });
});

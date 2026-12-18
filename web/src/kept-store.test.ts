import { test } from "node:test";
import assert from "node:assert/strict";
import { keptStoreOf, type StoreLine } from "./kept-store";

const store: StoreLine = { index: "stadeum", requests: "https://index.stadeum.ai/index/requests", listed: false };
const file: StoreLine = { index: "file", listed: false };
const other: StoreLine = { index: "other", requests: "https://other.example/index/requests", listed: false };

test("a server an index can read keeps Make public and List on: no store keeps its packages", () => {
  assert.equal(keptStoreOf({ reachable: true, listings: [store] }), null);
  assert.equal(keptStoreOf({ reachable: true, listings: [{ ...store, listed: true, kept: true }] }), null);
});

test("a desktop's first Put on the store asks the first followed index that takes requests", () => {
  assert.deepEqual(keptStoreOf({ reachable: false, listings: [file, store, other] }), { line: store, asked: false });
  assert.equal(keptStoreOf({ reachable: false, listings: [file] }), null, "no index strut to ask: Make public, as before");
  assert.equal(keptStoreOf({ reachable: false, listings: [] }), null);
});

test("once a store keeps it, or its ask waits, a press asks nothing again", () => {
  const kept = { ...other, listed: true, kept: true };
  assert.deepEqual(keptStoreOf({ reachable: false, listings: [store, kept] }), { line: kept, asked: true }, "the store it is kept on, not the first");
  const waiting = { ...store, asked: { status: "pending", keep: true } };
  assert.deepEqual(keptStoreOf({ reachable: false, listings: [waiting] }), { line: waiting, asked: true });
  const failed = { ...store, asked: { status: "error", keep: true } };
  assert.deepEqual(keptStoreOf({ reachable: false, listings: [failed] }), { line: failed, asked: false }, "an ask that failed is asked again");
  const listedAtBase = { ...store, listed: true, asked: { status: "listed" } };
  assert.deepEqual(keptStoreOf({ reachable: false, listings: [listedAtBase] }), { line: listedAtBase, asked: false }, "listed at an address, not kept");
});

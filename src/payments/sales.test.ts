/**
 * SALES (src/payments/sales.ts): this server's public packages bought for a
 * fixed price in sats, against the fake wallet. The service — prices,
 * priced and unpriced, an invoice made at the price on file, settled,
 * expired, swept after the buyer's page closed, no wallet, an unknown
 * package, the per-address allowance, the books still matching the wallet —
 * and on a server: the `/public/buy` routes open to anyone, the prices an
 * admin's, and the sale in Earnings.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createStrut } from "../createStrut.js";
import { WorkspaceManager } from "../workspace.js";
import { MemoryRunStore } from "../store.js";
import { FakeWallet } from "./fake-wallet.js";
import { lightningCapability, type LightningCapability } from "./lightning.js";
import { MemoryLedgerStore } from "./ledger-memory.js";
import { dayOf } from "./ledger.js";
import { readEarnings, type EarningsView } from "./earnings.js";
import { WALLET_ENV } from "./settings.js";
import { createSales, SALE_EXPIRY_SECS, SALE_FORGET_AFTER_MS, SaleError, saleDescription, type SaleErrorCode, type SalesDeps } from "./sales.js";

const T0 = Date.parse("2026-12-02T12:00:00Z");
const MIN = 60_000;

/** A sale service over a fake wallet and a memory ledger, on a clock the test moves. */
function setup(o: { packages?: string[]; wallet?: FakeWallet | null; file?: string; invoicesPerMinute?: number } = {}) {
  let now = T0;
  const clock = { now: () => now, move: (ms: number) => (now += ms) };
  const wallet = o.wallet === null ? null : (o.wallet ?? new FakeWallet({ now: clock.now }));
  const lightning: LightningCapability | null = wallet ? lightningCapability(wallet) : null;
  const ledger = new MemoryLedgerStore();
  let opened = false;
  let changes = 0;
  const deps: SalesDeps = {
    lightning: () => lightning,
    ledger: async () => ((opened = true), ledger),
    ledgerIfAny: async () => (opened ? ledger : null),
    publicPackages: async () => o.packages ?? ["acme/voxel", "acme/tools"],
    changed: () => void changes++,
    now: clock.now,
    ...(o.file ? { file: o.file } : {}),
    ...(o.invoicesPerMinute ? { invoicesPerMinute: o.invoicesPerMinute } : {}),
  };
  return { sales: createSales(deps), wallet, ledger, clock, changes: () => changes, opened: () => opened };
}

const refused = (code: SaleErrorCode, status: number) => (e: unknown) => e instanceof SaleError && e.code === code && e.status === status;

describe("sales: a public package for a price in sats", () => {
  it("priced and unpriced: only a public package with a price is offered; a price is whole sats, null takes it off sale", async () => {
    const { sales, changes } = setup();
    assert.deepEqual(await sales.offer(), { on: true, packages: [] }, "no price: nothing for sale");
    assert.deepEqual(await sales.prices(), { on: true, packages: [{ package: "acme/tools" }, { package: "acme/voxel" }] });

    await sales.setPrice("acme/voxel", 1000);
    assert.equal(changes(), 1, "a change tells the indexes");
    await sales.setPrice("acme/voxel", 1000);
    assert.equal(changes(), 1, "the same price again changes nothing");
    assert.deepEqual(await sales.offer(), { on: true, packages: [{ package: "acme/voxel", sats: 1000 }] });
    assert.deepEqual((await sales.prices()).packages, [{ package: "acme/tools" }, { package: "acme/voxel", sats: 1000 }]);

    await assert.rejects(sales.setPrice("other/thing", 10), refused("not_public", 404));
    for (const bad of [0, -5, 1.5, 10_000_001]) await assert.rejects(sales.setPrice("acme/tools", bad), refused("bad_price", 400), String(bad));
    await sales.setPrice("acme/voxel", null);
    assert.deepEqual((await sales.offer()).packages, []);
    assert.equal(changes(), 2);
  });

  it("made: the invoice comes from the wallet at the price on file, ten minutes, described Buy <package>, recorded in the ledger", async () => {
    const { sales, wallet, ledger } = setup();
    await sales.setPrice("acme/voxel", 1000);
    const inv = await sales.buy("acme/voxel", "1.2.3.4");
    assert.equal(inv.sats, 1000);
    assert.match(inv.payment_hash, /^[0-9a-f]{64}$/);
    assert.equal(inv.expires, new Date(T0 + SALE_EXPIRY_SECS * 1000).toISOString());
    const made = wallet!.invoices()[0]!;
    assert.equal(made.invoice, inv.invoice);
    assert.equal(made.msat, 1_000_000);
    assert.equal(made.description, saleDescription("acme/voxel"));
    assert.equal(made.description, "Buy acme/voxel");
    assert.deepEqual(await ledger.saleOf(inv.payment_hash), { paymentHash: inv.payment_hash, package: "acme/voxel", msat: 1_000_000, at: T0, expires: T0 + 600_000 });
    assert.deepEqual(await sales.read(inv.payment_hash), { package: "acme/voxel", sats: 1000, state: "pending" });
  });

  it("settled: the lookup books it once, with what settled; a booked one is read from the ledger", async () => {
    const { sales, wallet, ledger, clock } = setup();
    await sales.setPrice("acme/voxel", 1000);
    const inv = await sales.buy("acme/voxel", "a");
    clock.move(MIN);
    wallet!.settle(inv.payment_hash);
    assert.deepEqual(await sales.read(inv.payment_hash), { package: "acme/voxel", sats: 1000, state: "settled" });
    assert.deepEqual(await ledger.sold(), [{ day: dayOf(T0), package: "acme/voxel", count: 1, msat: 1_000_000 }]);
    const lookups = wallet!.calls.filter((c) => c.method === "lookup").length;
    assert.deepEqual(await sales.read(inv.payment_hash), { package: "acme/voxel", sats: 1000, state: "settled" });
    assert.equal(wallet!.calls.filter((c) => c.method === "lookup").length, lookups, "booked: the wallet is not asked again");
    assert.deepEqual(await ledger.openSales(), []);
  });

  it("expired: as the wallet says, or by the clock while the wallet cannot be asked", async () => {
    const { sales, wallet, clock } = setup();
    await sales.setPrice("acme/voxel", 1000);
    const one = await sales.buy("acme/voxel", "a");
    wallet!.expire(one.payment_hash);
    assert.equal((await sales.read(one.payment_hash)).state, "expired");
    const two = await sales.buy("acme/voxel", "a");
    wallet!.down();
    assert.equal((await sales.read(two.payment_hash)).state, "pending", "the wallet is down and the invoice still has time");
    clock.move(SALE_EXPIRY_SECS * 1000);
    assert.equal((await sales.read(two.payment_hash)).state, "expired");
  });

  it("swept after the page closed: what the wallet received is booked; an invoice never paid is forgotten a day past its expiry", async () => {
    const { sales, wallet, ledger, clock } = setup();
    await sales.setPrice("acme/voxel", 1000);
    await sales.setPrice("acme/tools", 250);
    const paid = await sales.buy("acme/voxel", "a");
    const unpaid = await sales.buy("acme/tools", "b");
    clock.move(2 * MIN);
    wallet!.settle(paid.payment_hash);
    // A payment that is no sale (credit, a deposit) is left alone.
    const other = await wallet!.makeInvoice({ msat: 5_000 });
    wallet!.settle(other.payment_hash);
    assert.deepEqual(await sales.check(), { booked: 1, forgotten: 0 });
    assert.equal((await ledger.saleOf(paid.payment_hash))?.settled, T0 + 2 * MIN);
    assert.deepEqual((await ledger.openSales()).map((s) => s.paymentHash), [unpaid.payment_hash]);
    assert.equal((await sales.read(paid.payment_hash)).state, "settled");
    assert.deepEqual(await sales.check(), { booked: 0, forgotten: 0 }, "nothing more");

    clock.move(SALE_EXPIRY_SECS * 1000 + SALE_FORGET_AFTER_MS);
    assert.deepEqual(await sales.check(), { booked: 0, forgotten: 1 });
    await assert.rejects(sales.read(unpaid.payment_hash), refused("unknown_sale", 404));
  });

  it("a sweep with nothing sold never opens the ledger, and a wallet that is down books nothing", async () => {
    const quiet = setup();
    assert.deepEqual(await quiet.sales.check(), { booked: 0, forgotten: 0 });
    assert.equal(quiet.opened(), false);
    assert.equal(quiet.wallet!.calls.length, 0);

    const { sales, wallet } = setup();
    await sales.setPrice("acme/voxel", 1000);
    const inv = await sales.buy("acme/voxel", "a");
    wallet!.settle(inv.payment_hash);
    wallet!.down();
    assert.deepEqual(await sales.check(), { booked: 0, forgotten: 0 });
    wallet!.down(false);
    assert.deepEqual(await sales.check(), { booked: 1, forgotten: 0 });
  });

  it("no wallet: offered with on false, and Buy is 503 wallet_off; a wallet that cannot make one is 503 wallet_unavailable", async () => {
    const off = setup({ wallet: null });
    await off.sales.setPrice("acme/voxel", 1000);
    assert.deepEqual(await off.sales.offer(), { on: false, packages: [{ package: "acme/voxel", sats: 1000 }] });
    await assert.rejects(off.sales.buy("acme/voxel", "a"), refused("wallet_off", 503));
    assert.equal(off.opened(), false, "no ledger for a refusal");

    const { sales, wallet } = setup();
    await sales.setPrice("acme/voxel", 1000);
    wallet!.down();
    await assert.rejects(sales.buy("acme/voxel", "a"), refused("wallet_unavailable", 503));
  });

  it("an unknown package, an unpriced one and an unknown sale are 404", async () => {
    const { sales, opened } = setup();
    await sales.setPrice("acme/voxel", 1000);
    await assert.rejects(sales.buy("other/thing", "a"), refused("not_for_sale", 404));
    await assert.rejects(sales.buy("acme/tools", "a"), refused("not_for_sale", 404), "public, but no price");
    await assert.rejects(sales.read("f".repeat(64)), refused("unknown_sale", 404));
    await assert.rejects(sales.read("not-a-hash"), refused("unknown_sale", 404));
    assert.equal(opened(), false, "a stranger's read never makes the ledger");
  });

  it("each address may ask for so many invoices a minute", async () => {
    const { sales, clock } = setup({ invoicesPerMinute: 2 });
    await sales.setPrice("acme/voxel", 1000);
    await sales.buy("acme/voxel", "a");
    await sales.buy("acme/voxel", "a");
    await assert.rejects(sales.buy("acme/voxel", "a"), refused("too_many_invoices", 429));
    await sales.buy("acme/voxel", "b");
    clock.move(MIN);
    await sales.buy("acme/voxel", "a");
  });

  it("the books still match the wallet: a sale is sats the wallet should hold, by day and by package", async () => {
    const { sales, wallet, ledger } = setup();
    await sales.setPrice("acme/voxel", 1000);
    await sales.setPrice("acme/tools", 250);
    for (const pkg of ["acme/voxel", "acme/voxel", "acme/tools"]) {
      const inv = await sales.buy(pkg, "a");
      wallet!.settle(inv.payment_hash);
    }
    await sales.buy("acme/voxel", "a"); // never paid
    const lightning = lightningCapability(wallet!);
    const view = await readEarnings({ ledger: async () => ledger, lightning: () => lightning, settle: () => sales.check() }, { wallet: true });
    assert.deepEqual(view.sold, {
      count: 3,
      msat: 2_250_000,
      days: [{ day: dayOf(T0), count: 3, msat: 2_250_000 }],
      packages: [
        { package: "acme/voxel", count: 2, msat: 2_000_000 },
        { package: "acme/tools", count: 1, msat: 250_000 },
      ],
    });
    assert.equal(view.wallet?.balance?.msat, 2_250_000);
    assert.equal(view.wallet?.expectedMsat, 2_250_000);
    assert.equal(view.wallet?.differenceMsat, 0, "the books check holds");
    const one = await readEarnings({ ledger: async () => ledger }, { package: "acme/tools" });
    assert.deepEqual(one.sold.packages, [{ package: "acme/tools", count: 1, msat: 250_000 }], "a view scoped to a package shows its own");
  });

  it("prices are kept on file", async () => {
    const dir = join(tmpdir(), `strut-sales-${randomUUID()}`);
    try {
      const file = join(dir, "payments", "prices.json");
      await setup({ file }).sales.setPrice("acme/voxel", 21);
      assert.deepEqual((await setup({ file }).sales.offer()).packages, [{ package: "acme/voxel", sats: 21 }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("sales on a server: /public/buy and the prices", () => {
  const KEY = "sales-key";
  const CLEARED = [...WALLET_ENV, "STRUT_RATE_URL", "STRUT_API_KEY", "STRUT_PEER_KEY", "STRUT_SECRET_KEY"];
  const json = { "content-type": "application/json" };
  const keyed = { authorization: `Bearer ${KEY}`, ...json };
  let dir: string;
  const saved: Record<string, string | undefined> = {};
  beforeEach(async () => {
    dir = join(tmpdir(), `strut-sales-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    for (const k of CLEARED) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    process.env["STRUT_API_KEY"] = KEY;
    process.env["STRUT_SECRET_KEY"] = "sales-secret";
  });
  afterEach(async () => {
    for (const k of CLEARED) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await rm(dir, { recursive: true, force: true });
  });

  it("one priced public package: GET lists it, POST makes an invoice for its price, settling it says settled, and Earnings shows the sale", async () => {
    const wallet = new FakeWallet();
    const strut = await createStrut({
      workspace: new WorkspaceManager(join(dir, "ws")),
      store: new MemoryRunStore(),
      webDist: join(dir, "dist"),
      scheduler: false,
      payments: { rate: async () => ({ usdPerBtc: 100_000, at: new Date().toISOString(), source: "test" }) },
      services: { lightning: lightningCapability(wallet) } as never,
    });
    try {
      const wf = "name: rig\ninput:\n  x:\n    type: string\nsteps:\n  - id: say\n    type: log\n    config:\n      message: \"{{ input.x }}\"\n";
      assert.equal((await strut.app.request("/workflows", { method: "POST", headers: keyed, body: JSON.stringify({ name: "rig", yaml: wf }) })).status, 201);
      const pub = await strut.app.request("/packages/publish", { method: "POST", headers: keyed, body: JSON.stringify({ package: "acme/voxel", version: "0.1.0", workflows: ["rig"], channel: "public", public: true }) });
      assert.equal(pub.status, 201, await pub.clone().text());
      const priv = await strut.app.request("/packages/publish", { method: "POST", headers: keyed, body: JSON.stringify({ package: "acme/hidden", version: "0.1.0", workflows: ["rig"] }) });
      assert.equal(priv.status, 201, await priv.clone().text());

      // The prices are an admin's; anyone may read what is for sale.
      assert.equal((await strut.app.request("/packages/prices", { headers: json })).status, 401);
      assert.deepEqual(await (await strut.app.request("/packages/prices", { headers: keyed })).json(), { on: true, packages: [{ package: "acme/voxel" }] }, "public packages alone");
      const hidden = await strut.app.request("/packages/prices", { method: "PUT", headers: keyed, body: JSON.stringify({ package: "acme/hidden", sats: 10 }) });
      assert.equal(hidden.status, 404, "a package that is not public is not sold");
      assert.equal((await strut.app.request("/packages/prices", { method: "PUT", headers: keyed, body: JSON.stringify({ package: "acme/voxel", sats: 1.5 }) })).status, 400);
      const set = await strut.app.request("/packages/prices", { method: "PUT", headers: keyed, body: JSON.stringify({ package: "acme/voxel", sats: 1000 }) });
      assert.equal(set.status, 200, await set.clone().text());
      assert.deepEqual(await set.json(), { on: true, packages: [{ package: "acme/voxel", sats: 1000 }] });

      const offer = await strut.app.request("/public/buy");
      assert.equal(offer.status, 200);
      assert.equal(offer.headers.get("access-control-allow-origin"), "*", "a store page reads it from the visitor's browser");
      assert.deepEqual(await offer.json(), { on: true, packages: [{ package: "acme/voxel", sats: 1000 }] });

      const pre = await strut.app.request("/public/buy", { method: "OPTIONS", headers: { origin: "https://index.stadeum.ai", "access-control-request-method": "POST" } });
      assert.equal(pre.status, 204);
      const bought = await strut.app.request("/public/buy", { method: "POST", headers: json, body: JSON.stringify({ package: "acme/voxel", sats: 1 }) });
      assert.equal(bought.status, 200, await bought.clone().text());
      const inv = (await bought.json()) as { invoice: string; payment_hash: string; sats: number; expires: string };
      assert.equal(inv.sats, 1000, "the price is the box's, never the caller's");
      assert.equal(wallet.invoices()[0]!.msat, 1_000_000);
      const read = () => strut.app.request(`/public/buy/${inv.payment_hash}`).then((r) => r.json());
      assert.deepEqual(await read(), { package: "acme/voxel", sats: 1000, state: "pending" });

      wallet.settle(inv.payment_hash);
      assert.deepEqual(await read(), { package: "acme/voxel", sats: 1000, state: "settled" });

      assert.equal((await strut.app.request("/public/buy", { method: "POST", headers: json, body: JSON.stringify({ package: "acme/hidden" }) })).status, 404);
      assert.equal((await strut.app.request("/public/buy", { method: "POST", headers: json, body: "{" })).status, 400);
      assert.equal((await strut.app.request(`/public/buy/${"0".repeat(64)}`)).status, 404);

      const earnings = (await (await strut.app.request("/earnings?wallet=1", { headers: keyed })).json()) as EarningsView;
      assert.deepEqual(earnings.sold.packages, [{ package: "acme/voxel", count: 1, msat: 1_000_000 }]);
      assert.equal(earnings.sold.count, 1);
      assert.equal(earnings.wallet?.differenceMsat, 0, "the books check holds");
    } finally {
      await strut.close();
    }
  });
});

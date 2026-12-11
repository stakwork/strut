import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MemorySecretStore, packageSecretName, inPackageSecrets, secretBlanks } from "./secret-store.js";
import addStep from "./steps/lib/secret/add.js";
import statusStep from "./steps/lib/secret/status.js";
import { fencedSecrets } from "./packages/fence.js";
import type { SecretsCapability } from "./capabilities.js";

/** A package's app sets a secret under its package's prefix: admin viewers only. */
describe("package secrets: names", () => {
  it("prefixes with the package, `/` and `-` mapped to `_`, and refuses names that are not plain", () => {
    assert.equal(packageSecretName("stadeum/devops", "GOOGLE_WORKSPACE_SA_KEY"), "stadeum__devops__GOOGLE_WORKSPACE_SA_KEY");
    assert.equal(packageSecretName("a-b/c", "X"), "a_b__c__X");
    assert.notEqual(packageSecretName("a-b/c", "X"), packageSecretName("a/b-c", "X"));
    for (const bad of ["", "1X", "A/B", "a-b", "stadeum/devops/X"]) assert.throws(() => packageSecretName("stadeum/devops", bad), /secret_name:/);
    assert.ok(inPackageSecrets("stadeum/devops", "stadeum__devops__K"));
    assert.ok(!inPackageSecrets("stadeum/devops", "stadeum__devops2__K"));
    assert.ok(!inPackageSecrets("stadeum/devops", "GITHUB_TOKEN"));
  });
});

describe("secret/add and secret/status from a package's app", () => {
  const mk = () => {
    const store = new MemorySecretStore();
    return { store, services: { secretBlanks: secretBlanks(store, () => ({})) } };
  };
  const call = (services: unknown, app: Record<string, unknown> | undefined, over: Record<string, unknown> = {}) =>
    ({ app, actor: "ada", workflow: "__run_step__", services, ...over }) as never;
  const pkgApp = { name: "stadeum/devops/app", version: "v1", package: "stadeum/devops", admin: true };

  it("stores under the package prefix, overwrites, and reports status without the value", async () => {
    const { store, services } = mk();
    assert.deepEqual(await addStep.run({ name: "K", value: "one" }, call(services, pkgApp)), { name: "stadeum__devops__K" });
    assert.equal(await store.get("stadeum__devops__K"), "one");
    assert.equal(await store.get("K"), undefined);
    await addStep.run({ name: "K", value: "two" }, call(services, pkgApp));
    assert.equal(await store.get("stadeum__devops__K"), "two");
    const st = await statusStep.run({ name: "K" }, call(services, pkgApp));
    assert.equal(st.set, true);
    assert.equal(st.name, "stadeum__devops__K");
    assert.ok(!JSON.stringify(st).includes("two"));
    assert.equal((await statusStep.run({ name: "OTHER" }, call(services, pkgApp))).set, false);
  });

  it("refuses a member viewer, an app of no package, an agent, a client-chosen prefix and a hidden name", async () => {
    const { store, services } = mk();
    const cfg = { name: "K", value: "v" };
    await assert.rejects(() => addStep.run(cfg, call(services, { ...pkgApp, admin: undefined })), /a person's/);
    await assert.rejects(() => addStep.run(cfg, call(services, { name: "x/y/app", version: "v1", admin: true })), /a person's/);
    await assert.rejects(() => addStep.run(cfg, call(services, pkgApp, { workflow: "builder" })), /a person's/);
    await assert.rejects(() => addStep.run(cfg, call(services, pkgApp, { actor: undefined })), /a person's/);
    for (const name of ["a/b", "stadeum/devops/K", "GITHUB_TOKEN/x"]) {
      await assert.rejects(() => addStep.run({ name, value: "v" }, call(services, pkgApp)), /secret_name:/);
    }
    await assert.rejects(() => addStep.run({ name: "K", value: " " }, call(services, pkgApp)), /secret_empty:/);
    // A name that looks like another package's prefix is just a suffix of ours.
    assert.deepEqual(await addStep.run({ name: "other__pkg__K", value: "v" }, call(services, pkgApp)), { name: "stadeum__devops__other__pkg__K" });
    assert.equal(await store.get("other__pkg__K"), undefined);
    // A plain name lands under the prefix: it can never reach GITHUB_TOKEN.
    await addStep.run({ name: "GITHUB_TOKEN", value: "v" }, call(services, pkgApp));
    assert.equal(await store.get("GITHUB_TOKEN"), undefined);
    assert.equal(await store.get("stadeum__devops__GITHUB_TOKEN"), "v");
    await assert.rejects(() => statusStep.run({ name: "K" }, call(services, { ...pkgApp, admin: undefined })), /admin's/);
  });

  it("the package's own steps read its prefix, and no other package's", async () => {
    const secrets = { get: async (n: string) => `v:${n}` } as SecretsCapability;
    const view = fencedSecrets(secrets, "stadeum/devops/step", { package: "stadeum/devops", secrets: [] } as never);
    assert.equal(await view.get("stadeum__devops__K"), "v:stadeum__devops__K");
    await assert.rejects(() => view.get("other__pkg__K"), /secret_fenced/);
    await assert.rejects(() => view.get("GITHUB_TOKEN"), /secret_fenced/);
  });
});

/**
 * Package secrets: a value for ONE package's steps alone.
 *
 * A secret has one value for everybody (`secrets.json`) or one for each
 * person (actor-secrets.ts), so two packages that declare the same name read
 * the same value. A host that connects each to a place of its own (Peel: two
 * apps, each for a server of the person's, both reading `RUNNER_CONNECTION`)
 * needs one for each. The steps don't change: the fence, which knows whose
 * step it is, reads the package's value first (`fencedSecrets`,
 * src/packages/fence.ts), then whatever everyone reads.
 *
 * One entry per (package, name) in any `SecretStore`, as
 * `P_<hex(package)>_<NAME>`: the actor secrets' file, whose own entries begin
 * `A_` and `AR_`. So none is in `GET /secrets`, and no step reads one by name.
 */

import { assertValidSecretName, type SecretInfo, type SecretStore } from "./secret-store.js";

export interface PackageSecretStore {
  get(pkg: string, name: string): Promise<string | undefined>;
  set(pkg: string, name: string, value: string): Promise<void>;
  /** Returns true if it existed. */
  delete(pkg: string, name: string): Promise<boolean>;
  /** One package's secret NAMES + metadata, never values. */
  list(pkg: string): Promise<SecretInfo[]>;
}

const prefixOf = (pkg: string): string => `P_${Buffer.from(pkg, "utf8").toString("hex")}_`;

function keyFor(pkg: string, name: string): string {
  assertValidSecretName(name);
  return prefixOf(pkg) + name;
}

export function packageSecretStore(secrets: SecretStore): PackageSecretStore {
  return {
    get: (pkg, name) => secrets.get(keyFor(pkg, name)),
    set: (pkg, name, value) => secrets.set(keyFor(pkg, name), value),
    delete: (pkg, name) => secrets.delete(keyFor(pkg, name)),
    async list(pkg) {
      const prefix = prefixOf(pkg);
      return (await secrets.list()).filter((s) => s.name.startsWith(prefix)).map((s) => ({ ...s, name: s.name.slice(prefix.length) }));
    },
  };
}

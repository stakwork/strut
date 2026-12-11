/**
 * Deployment-scoped secret store — the persistence behind the `secrets`
 * capability (see `capabilities.ts`). Steps still read credentials through
 * the read-only `ctx.services.secrets.get(name)` boundary (which keeps
 * cassette scrubbing working); this module is the *admin* side that lets a
 * UI / API create, list, and delete the values that boundary serves.
 *
 * Scope is deployment-global (one store per workspace), matching the
 * `STRUT_API_KEY` single-trust-domain model — NOT per-user. The mutating
 * endpoints are gated by `STRUT_API_KEY` (see `createStrut.ts`).
 *
 * **At-rest encryption.** Values are encrypted with AES-256-GCM using a key
 * derived (scrypt) from `STRUT_SECRET_KEY`. A random per-file salt is stored
 * in the header. Without `STRUT_SECRET_KEY` set, a fixed dev passphrase is
 * used and a one-time warning is logged — the on-disk file is then only
 * obfuscated, not meaningfully protected. Set `STRUT_SECRET_KEY` in any real
 * deployment.
 */

import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
  scryptSync,
} from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { bootEnv, hiddenFromSteps } from "./env.js";

/** Metadata about a stored secret. Deliberately never includes the value —
 *  `list()` and the `GET /secrets` endpoint return only this shape. */
export interface SecretInfo {
  name: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Admin interface for managing secrets. The step-facing read path
 * (`SecretsCapability.get`) is intentionally separate and narrower; build it
 * over a store with `secretsCapability(store)` in `capabilities.ts`.
 */
export interface SecretStore {
  /** Read a secret value (decrypted), or undefined if not set. */
  get(name: string): Promise<string | undefined>;
  /** Create or overwrite a secret. */
  set(name: string, value: string): Promise<void>;
  /** Delete a secret. Returns true if it existed. */
  delete(name: string): Promise<boolean>;
  /** List secret NAMES + metadata — never values. */
  list(): Promise<SecretInfo[]>;
}

// ── name validation ──────────────────────────────────────────────────────

/** Secret names are env-var-style identifiers: letters, digits, underscore,
 *  not starting with a digit. Keeps them safe as keys + matches the
 *  `secrets.get("NAME")` convention. */
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isValidSecretName(name: string): boolean {
  return NAME_RE.test(name);
}

// ── filling a blank ──────────────────────────────────────────────────────

/** The one write a person makes from an app (plans/member-rights.md
 *  "Adding a secret"; `secret/add`): a secret this deployment has no value
 *  for, never one it has. `ctx.services.secretBlanks`, set by createStrut
 *  when strut owns the store. */
export interface SecretBlanks {
  /** Store `value` under `name` → the name alone. Throws `secret_name:` for
   *  a name that is not one, `secret_empty:` for an empty value, and
   *  `secret_set:` when the name has a value in the store or in the
   *  environment — never naming the value. With `actor`, the blank is that
   *  ACTOR's (actor-secrets.ts): set unless the actor has a value of its own
   *  — what `ssh/keygen` stores a person's key in. */
  fill(name: string, value: string, actor?: string): Promise<{ name: string }>;
  /** Store `value` under `name`, replacing any: a package's own secret, named by
   *  `packageSecretName`, rotated by an admin (`secret/add` from a package's app).
   *  Same name, value and hidden-name rules as `fill`; never for a name that is
   *  not a package's (`secret_name:`). */
  put(name: string, value: string): Promise<{ name: string }>;
  /** Whether the store holds `name`, and when it last changed — never the value. */
  status(name: string): Promise<{ name: string; set: boolean; updatedAt?: string }>;
}

/** The deployment secret name a package's app or workflow uses for `name`:
 *  `<publisher>__<package>__<NAME>`, with `-` as `_` (`stadeum/devops` +
 *  `GOOGLE_WORKSPACE_SA_KEY` → `stadeum__devops__GOOGLE_WORKSPACE_SA_KEY`).
 *  `/` and `-` are not secret-name characters; package names hold no `_`, so
 *  two packages never share a prefix. Throws `secret_name:` for a `name` that
 *  is not a plain secret name, so an app can never name another package's. */
export function packageSecretName(pkg: string, name: string): string {
  if (!isValidSecretName(name)) throw new Error(`secret_name: "${name.slice(0, 80)}" is not a secret name — letters, digits and _, not starting with a digit`);
  return `${pkg.split("/").map((p) => p.replace(/-/g, "_")).join("__")}__${name}`;
}

/** Is `name` under `pkg`'s secret prefix (`packageSecretName`)? */
export const inPackageSecrets = (pkg: string, name: string): boolean => name.startsWith(packageSecretName(pkg, "X").slice(0, -1)) && isValidSecretName(name);

/** The part of an actor-secret store (actor-secrets.ts) a fill needs. */
interface ActorBlanks {
  get(actor: string, name: string): Promise<string | undefined>;
  set(actor: string, name: string, value: string): Promise<void>;
}

/** Fill-a-blank over `store`, with `env` (the boot environment, which the
 *  secrets capability falls back to) counted as set. A store value would
 *  shadow the env's, so either refuses: a person never replaces the team's
 *  model or GitHub key with their own. One fill at a time, so two never
 *  both find the name blank. */
export function secretBlanks(
  store: SecretStore,
  env: () => Record<string, string | undefined> = bootEnv,
  actors?: ActorBlanks,
): SecretBlanks {
  let last: Promise<unknown> = Promise.resolve();
  const checked = (name: string, value: string) => {
    if (!isValidSecretName(name)) throw new Error(`secret_name: "${name.slice(0, 80)}" is not a secret name — letters, digits and _, not starting with a digit`);
    if (hiddenFromSteps(name)) throw new Error(`secret_name: ${name} is read by the server alone, never by a step — an admin sets it`);
    if (!value.trim()) throw new Error(`secret_empty: no value for ${name}`);
  };
  return {
    put(name, value) {
      const run = last.then(async () => {
        checked(name, value);
        await store.set(name, value);
        return { name };
      });
      last = run.catch(() => {});
      return run;
    },
    async status(name) {
      const info = (await store.list()).find((i) => i.name === name);
      return { name, set: !!info, ...(info ? { updatedAt: info.updatedAt } : {}) };
    },
    fill(name, value, actor) {
      const run = last.then(async () => {
        if (!isValidSecretName(name)) throw new Error(`secret_name: "${name.slice(0, 80)}" is not a secret name — letters, digits and _, not starting with a digit`);
        if (hiddenFromSteps(name)) throw new Error(`secret_name: ${name} is read by the server alone, never by a step — an admin sets it`);
        if (!value.trim()) throw new Error(`secret_empty: no value for ${name}`);
        if (actor !== undefined) {
          if (!actors) throw new Error("secret_actor: this server keeps no per-person secrets");
          if ((await actors.get(actor, name)) !== undefined) throw new Error(`secret_set: ${name} already has a value for this person`);
          await actors.set(actor, name, value);
          return { name };
        }
        const fromEnv = env()[name];
        if ((await store.get(name)) !== undefined || (fromEnv !== undefined && fromEnv !== "")) {
          throw new Error(`secret_set: ${name} already has a value here — an admin changes or removes it`);
        }
        await store.set(name, value);
        return { name };
      });
      last = run.catch(() => {});
      return run;
    },
  };
}

export function assertValidSecretName(name: string): void {
  if (!isValidSecretName(name)) {
    throw new Error(
      `invalid secret name "${name}" — use letters, digits, underscore (not starting with a digit)`,
    );
  }
}

// ── encryption helpers ───────────────────────────────────────────────────

const ENV_KEY = "STRUT_SECRET_KEY";
const DEV_PASSPHRASE = "strut-insecure-dev-key";
let warnedNoKey = false;

function passphrase(): string {
  const v = bootEnv()[ENV_KEY];
  if (v && v.length > 0) return v;
  if (!warnedNoKey) {
    warnedNoKey = true;
    console.warn(
      `[strut] ${ENV_KEY} is not set — secrets are stored with a default key (obfuscated, NOT securely encrypted). Set ${ENV_KEY} in production.`,
    );
  }
  return DEV_PASSPHRASE;
}

interface EncryptedValue {
  iv: string;
  tag: string;
  ct: string;
  createdAt: string;
  updatedAt: string;
}

interface SecretsFile {
  version: 1;
  salt: string;
  secrets: Record<string, EncryptedValue>;
}

function fresh(): SecretsFile {
  return { version: 1, salt: randomBytes(16).toString("base64"), secrets: {} };
}

/** Each salt's key, with the passphrase it came from. scrypt is slow on
 *  purpose (tens of ms) and synchronous, so deriving it on every read
 *  blocked the whole server: a page that read 80 secrets stalled for
 *  seconds. A file's salt never changes, so its key is derived once. */
const derived = new Map<string, { pass: string; key: Buffer }>();

function deriveKey(salt: Buffer): Buffer {
  const pass = passphrase();
  const id = salt.toString("base64");
  const known = derived.get(id);
  if (known?.pass === pass) return known.key;
  const key = scryptSync(pass, salt, 32);
  derived.set(id, { pass, key });
  return key;
}

function encrypt(value: string, salt: Buffer): { iv: string; tag: string; ct: string } {
  const key = deriveKey(salt);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(value, "utf-8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { iv: iv.toString("base64"), tag: tag.toString("base64"), ct: ct.toString("base64") };
}

function decrypt(enc: EncryptedValue, salt: Buffer): string {
  const key = deriveKey(salt);
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(enc.iv, "base64"));
  decipher.setAuthTag(Buffer.from(enc.tag, "base64"));
  const pt = Buffer.concat([
    decipher.update(Buffer.from(enc.ct, "base64")),
    decipher.final(),
  ]);
  return pt.toString("utf-8");
}

// ── filesystem implementation ────────────────────────────────────────────

/** Filesystem-backed, encrypted secret store. Persists a single
 *  `<workspace>/secrets.json` with a random per-file salt + AES-256-GCM
 *  values. The default for the standard server. A second instance with its
 *  own `filename` keeps a separate, equally encrypted file beside it — how
 *  `mothership.ts` holds delegations off the services bag. */
export class FileSecretStore implements SecretStore {
  private file: string;
  /** The file as read once, shared: two calls racing the first read must
   *  edit the same object, or the later save drops the earlier change. */
  private loaded: Promise<SecretsFile> | null = null;
  /** Saves run one after another, so the file is never written twice at once. */
  private saving: Promise<void> = Promise.resolve();

  constructor(workspaceRoot: string, filename = "secrets.json") {
    this.file = join(workspaceRoot, filename);
  }

  private load(): Promise<SecretsFile> {
    // A failed read isn't kept, so the next call tries again.
    this.loaded ??= this.read().catch((err) => {
      this.loaded = null;
      throw err;
    });
    return this.loaded;
  }

  /** A missing file starts a fresh store. One that can't be parsed is moved
   *  aside first, so the next save can't destroy the only copy. Any other
   *  read error is thrown: the file may be fine. */
  private async read(): Promise<SecretsFile> {
    let raw: string;
    try {
      raw = await readFile(this.file, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      return fresh();
    }
    try {
      const data = JSON.parse(raw) as SecretsFile;
      if (typeof data?.salt === "string" && typeof data.secrets === "object" && data.secrets) return data;
    } catch {}
    const aside = `${this.file}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    await rename(this.file, aside);
    await chmod(aside, 0o600);
    console.warn(`[strut] ${this.file} could not be parsed; moved it to ${aside} and started a fresh secret store`);
    return fresh();
  }

  /** Writes owner-only (0600) to a temp file beside the target, synced, then
   *  renames it over, so a crash mid-write never leaves a truncated file. */
  private save(data: SecretsFile): Promise<void> {
    const write = async () => {
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600, flag: "wx", flush: true });
        await rename(tmp, this.file);
      } catch (err) {
        await rm(tmp, { force: true });
        throw err;
      }
    };
    this.saving = this.saving.then(write, write);
    return this.saving;
  }

  async get(name: string): Promise<string | undefined> {
    const data = await this.load();
    const enc = data.secrets[name];
    if (!enc) return undefined;
    return decrypt(enc, Buffer.from(data.salt, "base64"));
  }

  async set(name: string, value: string): Promise<void> {
    assertValidSecretName(name);
    const data = await this.load();
    const salt = Buffer.from(data.salt, "base64");
    const now = new Date().toISOString();
    const existing = data.secrets[name];
    data.secrets[name] = {
      ...encrypt(value, salt),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    await this.save(data);
  }

  async delete(name: string): Promise<boolean> {
    const data = await this.load();
    if (!(name in data.secrets)) return false;
    delete data.secrets[name];
    await this.save(data);
    return true;
  }

  async list(): Promise<SecretInfo[]> {
    const data = await this.load();
    return Object.entries(data.secrets)
      .map(([name, v]) => ({ name, createdAt: v.createdAt, updatedAt: v.updatedAt }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
}

// ── in-memory implementation (tests / ephemeral) ──────────────────────────

/** In-memory secret store. No encryption (nothing hits disk). For tests and
 *  ephemeral / library usage. */
export class MemorySecretStore implements SecretStore {
  private map = new Map<string, { value: string; createdAt: string; updatedAt: string }>();

  async get(name: string): Promise<string | undefined> {
    return this.map.get(name)?.value;
  }

  async set(name: string, value: string): Promise<void> {
    assertValidSecretName(name);
    const now = new Date().toISOString();
    const existing = this.map.get(name);
    this.map.set(name, { value, createdAt: existing?.createdAt ?? now, updatedAt: now });
  }

  async delete(name: string): Promise<boolean> {
    return this.map.delete(name);
  }

  async list(): Promise<SecretInfo[]> {
    return [...this.map.entries()]
      .map(([name, v]) => ({ name, createdAt: v.createdAt, updatedAt: v.updatedAt }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
}

/** Test-only: reset the one-time no-key warning so tests stay deterministic. */
export function _resetSecretWarning(): void {
  warnedNoKey = false;
}

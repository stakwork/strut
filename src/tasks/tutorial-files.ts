/**
 * A skill's tutorial files: `<dataDir>/tasks/tutorials/<skill-slug>/<path>`,
 * owner-only, or memory where the task store is. Mirrors `test-files.ts`:
 * path-traversal protection, owner-only permissions, and a 3.8 MB cap so
 * every image fits inside an app's `step_run` JSON response (base64).
 */
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

/** The most one tutorial file may be: matches `TEST_FILE_MAX_BYTES` (3.8 MB). */
export const TUTORIAL_FILE_MAX_BYTES = 3_800_000;

/** Kebab-case skill slug, e.g. `scan-cover`, `scan-page`, `scan-back-cover`. */
export const SKILL_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
export const SKILL_SLUG_MAX = 128;

export function isSkillSlug(slug: string): boolean {
  return slug.length > 0 && slug.length <= SKILL_SLUG_MAX && SKILL_SLUG_RE.test(slug);
}

const IMAGE_MEDIA_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  avif: "image/avif",
  pdf: "application/pdf",
};

/** The media type a tutorial file path's extension indicates; octet-stream otherwise. */
export function tutorialMediaTypeOf(path: string): string {
  const file = path.split("/").pop() ?? "";
  const dot = file.lastIndexOf(".");
  return (dot > 0 && IMAGE_MEDIA_TYPES[file.slice(dot + 1).toLowerCase()]) || "application/octet-stream";
}

/** Validates a relative file path under a skill's tutorial folder. */
export function tutorialFilePathOk(path: string): string {
  if (
    typeof path !== "string" ||
    !path ||
    path.length > 1024 ||
    path.startsWith("/") ||
    path.includes("\\") ||
    path.includes("\0") ||
    path.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
  ) {
    throw new Error(`not a path under the skill's tutorial files: ${JSON.stringify(path)}`);
  }
  return path;
}

export interface TutorialFiles {
  put(skill: string, path: string, bytes: Uint8Array): Promise<void>;
  /** Null when it is not there. */
  read(skill: string, path: string): Promise<Uint8Array | null>;
  has(skill: string, path: string): Promise<boolean>;
  /** Removes every tutorial file for `skill` (when the skill is deleted). */
  removeAll(skill: string): Promise<void>;
}

/** `<dataDir>/tasks/tutorials`. */
export function tutorialFilesRoot(dataDir: string): string {
  return join(dataDir, "tasks", "tutorials");
}

/** Under `root`, one folder per skill slug, each path kept inside its folder. */
export function dirTutorialFiles(root: string): TutorialFiles {
  const skillDir = (skill: string) => {
    if (!isSkillSlug(skill)) throw new Error(`not a skill slug: ${JSON.stringify(skill)}`);
    const base = resolve(root);
    const dir = resolve(base, skill);
    if (!dir.startsWith(base + sep)) throw new Error(`not a skill slug: ${JSON.stringify(skill)}`);
    return dir;
  };
  const where = (skill: string, path: string) => {
    const dir = skillDir(skill);
    tutorialFilePathOk(path);
    const file = resolve(dir, path);
    if (!file.startsWith(dir + sep)) throw new Error(`not a path under the skill's tutorial files: ${JSON.stringify(path)}`);
    return file;
  };
  return {
    async put(skill, path, bytes) {
      const file = where(skill, path);
      if (bytes.byteLength > TUTORIAL_FILE_MAX_BYTES) {
        throw new Error(`tutorial file ${JSON.stringify(path)} is ${bytes.byteLength} bytes; max is ${TUTORIAL_FILE_MAX_BYTES}`);
      }
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(file, bytes, { mode: 0o600 });
    },
    async read(skill, path) {
      try {
        return new Uint8Array(await readFile(where(skill, path)));
      } catch (err: any) {
        if (err?.code === "ENOENT" || err?.code === "EISDIR") return null;
        throw err;
      }
    },
    async has(skill, path) {
      try {
        return (await stat(where(skill, path))).isFile();
      } catch (err: any) {
        if (err?.code === "ENOENT") return false;
        throw err;
      }
    },
    async removeAll(skill) {
      await rm(skillDir(skill), { recursive: true, force: true });
    },
  };
}

export function memoryTutorialFiles(): TutorialFiles {
  const files = new Map<string, Uint8Array>();
  const key = (skill: string, path: string) => {
    if (!isSkillSlug(skill)) throw new Error(`not a skill slug: ${JSON.stringify(skill)}`);
    tutorialFilePathOk(path);
    return `${skill}\0${path}`;
  };
  return {
    async put(skill, path, bytes) {
      const k = key(skill, path);
      if (bytes.byteLength > TUTORIAL_FILE_MAX_BYTES) {
        throw new Error(`tutorial file ${JSON.stringify(path)} is ${bytes.byteLength} bytes; max is ${TUTORIAL_FILE_MAX_BYTES}`);
      }
      files.set(k, new Uint8Array(bytes));
    },
    async read(skill, path) {
      const b = files.get(key(skill, path));
      return b ? new Uint8Array(b) : null;
    },
    async has(skill, path) {
      return files.has(key(skill, path));
    },
    async removeAll(skill) {
      if (!isSkillSlug(skill)) throw new Error(`not a skill slug: ${JSON.stringify(skill)}`);
      const prefix = `${skill}\0`;
      for (const k of [...files.keys()]) {
        if (k.startsWith(prefix)) files.delete(k);
      }
    },
  };
}

/**
 * The files a piece of code reads: `readFile` from `node:fs/promises` and
 * `readFileSync` wrapped while `fn` runs, the builtins' ESM bindings synced so
 * a module's own `import { readFile }` goes through them. For the tests that hold a read
 * to what it returns (or what changed since a mark), never every record on
 * file: a server holds 100k+ of them after months.
 */
import { createRequire, syncBuiltinESMExports } from "node:module";

const require = createRequire(import.meta.url);
const fsp = require("node:fs/promises") as { readFile: (...args: unknown[]) => Promise<unknown> };
const fs = require("node:fs") as { readFileSync: (...args: unknown[]) => unknown };

/** `fn`'s value, and each file under `dir` it read, in order (a file read twice is listed twice). */
export async function countReads<T>(dir: string, fn: () => Promise<T>): Promise<{ value: T; reads: string[] }> {
  const reads: string[] = [];
  const { readFile } = fsp;
  const { readFileSync } = fs;
  const note = (file: unknown) => {
    if (typeof file === "string" && file.startsWith(dir)) reads.push(file);
  };
  fsp.readFile = (file: unknown, ...rest: unknown[]) => {
    note(file);
    return readFile(file, ...rest);
  };
  fs.readFileSync = (file: unknown, ...rest: unknown[]) => {
    note(file);
    return readFileSync(file, ...rest);
  };
  syncBuiltinESMExports();
  try {
    return { value: await fn(), reads };
  } finally {
    fsp.readFile = readFile;
    fs.readFileSync = readFileSync;
    syncBuiltinESMExports();
  }
}

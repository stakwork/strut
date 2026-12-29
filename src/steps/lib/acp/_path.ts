import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";

/** Is `cmd` an executable file in one of `path`'s folders? */
export function onPath(cmd: string, path: string | undefined): boolean {
  return folderOnPath(cmd, path) !== undefined;
}

/** The first of `path`'s folders with `cmd` in it: the one that runs. */
export function folderOnPath(cmd: string, path: string | undefined): string | undefined {
  return (path ?? "").split(delimiter).find((dir) => dir !== "" && executable(join(dir, cmd)));
}

function executable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

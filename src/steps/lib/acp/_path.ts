import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";

/** Is `cmd` an executable file in one of `path`'s folders? */
export function onPath(cmd: string, path: string | undefined): boolean {
  return (path ?? "").split(delimiter).some((dir) => dir !== "" && executable(join(dir, cmd)));
}

function executable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

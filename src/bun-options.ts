// src/bun-options.ts — how codex-collab starts its own code with Bun
//
// Left to itself, Bun reads files of the folder it is started in: `.env`, into
// the environment; `bunfig.toml`, which can name code to run first
// (`preload`); `tsconfig.json` or `jsconfig.json`, there or in a folder above,
// whose `paths` can put another file in place of the very script it was told
// to run. codex-collab is started in the user's projects, where a sandboxed
// Codex can write, and itself runs outside the sandbox. So none of them is
// read: not by the installed command (its first line, or its shim on Windows,
// has these options), nor by any process it starts of its own.

import { join } from "node:path";

/** Bun's options for running codex-collab's own code, ahead of `run` or the
 *  script. For two of the files Bun takes no "none", only another in their
 *  place: an empty one. On Windows, which has no `/dev/null`, those are ours,
 *  beside this code in a checkout and beside the built CLI in an install. */
export function bunOptions(platform: string = process.platform): string[] {
  const empty = (file: string) => platform === "win32" ? join(import.meta.dir, file) : "/dev/null";
  return ["--no-env-file", `--config=${empty("no-bunfig.toml")}`, `--tsconfig-override=${empty("no-tsconfig.json")}`];
}

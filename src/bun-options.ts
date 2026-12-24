// src/bun-options.ts — how codex-collab starts its own code with Bun
//
// Left to itself, Bun reads two files of the folder it is started in: `.env`,
// into the environment, and `bunfig.toml`, which can name code to run first
// (`preload`). codex-collab is started in the user's projects, where a
// sandboxed Codex can write, and itself runs outside the sandbox. So neither
// file is read: not by the installed command (its first line, or its shim on
// Windows, has these options), nor by any process it starts of its own.

import { join } from "node:path";

/** Bun's options for running codex-collab's own code, ahead of `run` or the
 *  script. Bun takes no option for "no bunfig.toml", only another file for
 *  it: an empty one. On Windows, which has no `/dev/null`, it is ours, beside
 *  this code in a checkout and beside the built CLI in an install. */
export function bunOptions(platform: string = process.platform): string[] {
  return ["--no-env-file", `--config=${platform === "win32" ? join(import.meta.dir, "no-bunfig.toml") : "/dev/null"}`];
}

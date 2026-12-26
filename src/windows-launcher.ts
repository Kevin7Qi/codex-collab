import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { win32 } from "node:path";

function canonical(path: string): string {
  try { return realpathSync(path); } catch { return win32.normalize(path); }
}

function searchDirs(path: string | undefined): string[] {
  return (path ?? "").split(";").map(dir => dir.replace(/^"(.*)"$/, "$1")).filter(dir =>
    /^[a-z]:[\\/]|^\\\\[^\\]/i.test(dir));
}

function workspaceMatcher(cwd = process.cwd()): (dir: string) => boolean {
  const workspace = win32.resolve(cwd);
  const roots = [workspace, canonical(workspace)];
  return dir => roots.some(root => {
    const relative = win32.relative(root, dir);
    return relative !== ".." && !relative.startsWith("..\\") && !win32.isAbsolute(relative);
  });
}

/** cmd.exe by its full path: by its name alone, one in the current folder
 *  would be started. */
export function windowsCommandShell(): string {
  return win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe");
}

export function findWindowsLauncher(
  name: string, path: string | undefined, cwd?: string, onSkipped?: (file: string) => void,
): string | undefined {
  const names = win32.extname(name) ? [name] : [`${name}.exe`, `${name}.cmd`, `${name}.bat`];
  const isWorkspace = workspaceMatcher(cwd);
  for (const dir of searchDirs(path)) {
    const resolvedDir = isWorkspace(dir) ? dir : canonical(dir);
    const insideWorkspace = isWorkspace(resolvedDir);
    if (insideWorkspace && !onSkipped) continue;
    for (const candidate of names) {
      const file = win32.join(dir, candidate);
      try {
        if (!statSync(file).isFile()) continue;
        if (insideWorkspace) {
          onSkipped?.(win32.join(resolvedDir, candidate));
        } else {
          const resolved = realpathSync(file);
          if (!isWorkspace(win32.dirname(resolved))) return resolved;
          onSkipped?.(resolved);
        }
      } catch { /* not a usable launcher */ }
    }
  }
}

export class WorkspaceLauncherError extends Error {
  readonly code = "ENOENT";

  constructor(file: string, prefix = "") {
    super(`${prefix}Skipped launcher "${file}" because it is inside the target workspace and could be written by sandboxed processes. Install it outside the workspace, or use a project directory instead of your Windows profile as the workspace.`);
  }
}

function npmCodexNodeDir(shim: string, path: string | undefined, cwd?: string): string | undefined {
  if (!/[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js\b/i.test(readFileSync(shim, "utf8"))) return;
  const dir = win32.dirname(shim);
  if (existsSync(win32.join(dir, "node.exe"))) {
    if (findWindowsLauncher("node.exe", dir, cwd)) return;
    throw new Error("Cannot use the Codex shim's adjacent node.exe outside the workspace");
  }
  const node = findWindowsLauncher("node.exe", path, cwd);
  const nodeDir = node && win32.dirname(node);
  if (!nodeDir || nodeDir.includes(";")) {
    throw Object.assign(new Error("Cannot find a trusted node.exe on PATH for the Codex npm shim"), { code: "ENOENT" });
  }
  return nodeDir;
}

export function windowsLaunch(
  command: string[], overrides?: NodeJS.ProcessEnv, cwd?: string,
): { file: string; args: string[]; env: NodeJS.ProcessEnv; windowsVerbatimArguments?: boolean } {
  const [name, ...args] = command;
  const env = { ...process.env, ...overrides };
  const pathOverride = Object.entries(overrides ?? {}).find(([key]) => /^path$/i.test(key));
  if (pathOverride) {
    for (const key of Object.keys(env)) {
      if (/^path$/i.test(key)) delete env[key];
    }
    env[pathOverride[0]] = pathOverride[1];
  }
  const path = pathOverride ? pathOverride[1] : process.env.PATH;
  let skipped: string | undefined;
  const file = win32.isAbsolute(name) ? name : findWindowsLauncher(name, path, cwd, candidate => { skipped ??= candidate; });
  if (!file) {
    if (skipped) throw new WorkspaceLauncherError(skipped);
    throw Object.assign(new Error(`${name} is not on PATH.`), { code: "ENOENT" });
  }
  if (!/\.(cmd|bat)$/i.test(file)) return { file, args, env };

  if (win32.basename(name, win32.extname(name)).toLowerCase() === "codex") {
    const nodeDir = npmCodexNodeDir(file, path, cwd);
    if (nodeDir) {
      const pathKey = Object.keys(env).find(key => /^path$/i.test(key)) ?? "PATH";
      env[pathKey] = `${nodeDir};${path ?? ""}`;
    }
  }

  for (const key of Object.keys(env)) {
    if (/^(nodefaultcurrentdirectoryinexepath|codex_collab_launcher_\d+)$/i.test(key)) delete env[key];
  }
  env.NoDefaultCurrentDirectoryInExePath = "1";

  const values = [file, ...args];
  if (values.some(value => /["\r\n\0]/.test(value))) throw new Error("Invalid Windows launcher argument");
  const refs = values.map((value, index) => {
    const key = `CODEX_COLLAB_LAUNCHER_${index}`;
    env[key] = value;
    return `"%${key}%"`;
  });
  return {
    file: windowsCommandShell(),
    args: ["/d", "/s", "/v:off", "/c", `"${refs.join(" ")}"`],
    env, windowsVerbatimArguments: true,
  };
}

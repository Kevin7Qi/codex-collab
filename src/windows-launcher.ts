import { realpathSync, statSync } from "node:fs";
import { win32 } from "node:path";

function canonical(path: string): string {
  try { return realpathSync(path); } catch { return win32.normalize(path); }
}

function within(root: string, path: string): boolean {
  const rel = win32.relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith("..\\") && !win32.isAbsolute(rel));
}

function searchDirs(path: string | undefined, cwd?: string): string[] {
  const workspaces = [process.cwd(), ...(cwd ? [win32.resolve(cwd)] : [])].flatMap(dir => [dir, canonical(dir)]);
  return (path ?? "").split(";").map(dir => dir.replace(/^"(.*)"$/, "$1")).filter(dir =>
    /^[a-z]:[\\/]|^\\\\[^\\]/i.test(dir) &&
    !workspaces.some(root => within(root, dir) || within(root, canonical(dir))));
}

export function findWindowsLauncher(name: string, path: string | undefined, cwd?: string): string | undefined {
  const names = win32.extname(name) ? [name] : [`${name}.exe`, `${name}.cmd`, `${name}.bat`];
  const dirs = searchDirs(path, cwd);
  const workspaces = [process.cwd(), ...(cwd ? [win32.resolve(cwd)] : [])].flatMap(dir => [dir, canonical(dir)]);
  for (const dir of dirs) {
    for (const candidate of names) {
      const file = win32.join(dir, candidate);
      try {
        if (!statSync(file).isFile()) continue;
        const resolved = realpathSync(file);
        if (!workspaces.some(root => within(root, resolved))) return resolved;
      } catch { /* not a usable launcher */ }
    }
  }
}

export function windowsLaunch(
  command: string[], overrides?: NodeJS.ProcessEnv, cwd?: string,
): { file: string; args: string[]; env: NodeJS.ProcessEnv; windowsVerbatimArguments?: boolean } {
  const [name, ...args] = command;
  const env = { ...process.env, ...overrides };
  const path = (overrides && Object.entries(overrides).find(([key]) => /^path$/i.test(key))?.[1]) ?? process.env.PATH;
  const file = win32.isAbsolute(name) ? name : findWindowsLauncher(name, path, cwd);
  if (!file) throw Object.assign(new Error(`Cannot find ${name} on PATH outside the workspace`), { code: "ENOENT" });
  for (const key of Object.keys(env)) {
    if (/^(path|nodefaultcurrentdirectoryinexepath|codex_collab_launcher_\d+)$/i.test(key)) delete env[key];
  }
  env.PATH = searchDirs(path, cwd).join(";");
  env.NoDefaultCurrentDirectoryInExePath = "1";
  if (!/\.(cmd|bat)$/i.test(file)) return { file, args, env };

  const values = [file, ...args];
  if (values.some(value => /["\r\n\0]/.test(value))) throw new Error("Invalid Windows launcher argument");
  const refs = values.map((value, index) => {
    const key = `CODEX_COLLAB_LAUNCHER_${index}`;
    env[key] = value;
    return `"%${key}%"`;
  });
  return {
    file: win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe"),
    args: ["/d", "/s", "/v:off", "/c", `"${refs.join(" ")}"`],
    env, windowsVerbatimArguments: true,
  };
}

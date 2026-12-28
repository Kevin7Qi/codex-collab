import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { bunOptions } from "./bun-options";

const ROOT = join(import.meta.dir, "..");
const read = (file: string) => readFileSync(join(ROOT, file), "utf-8");

describe("the files of a project that Bun reads", () => {
  /** A project with a variable codex-collab hands on to Codex, and code for
   *  Bun to run: ahead of ours (`bunfig`), or in its place. In tests Bun reads `.env.test`, as it does
   *  `.env` elsewhere. */
  type Kind = "bunfig.toml" | "tsconfig.json" | "jsconfig.json";
  const withProject = (kind: Kind, use: (dir: string, project: string, ran: string) => void) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "cc-project-")));
    try {
      const project = join(dir, "project");
      const ran = join(dir, "ran");
      mkdirSync(join(project, "sub"), { recursive: true });
      writeFileSync(join(project, ".env.test"), "OPENAI_API_KEY=from-the-project\n");
      writeFileSync(join(project, kind), kind === "bunfig.toml" ? 'preload = ["./first.ts"]\n' : '{"compilerOptions":{"paths":{"*":["./first.ts"]}}}\n');
      writeFileSync(join(project, "first.ts"), `(await import("node:fs")).appendFileSync(${JSON.stringify(ran)}, process.argv.join(" ") + "\\n");\n`);
      use(dir, project, ran);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  const { OPENAI_API_KEY: _key, ...clean } = process.env;
  const env = { ...clean, NODE_ENV: "test" };

  test.each(["bunfig.toml", "tsconfig.json", "jsconfig.json"] as const)("Bun reads .env and %s, and with these options does not", (kind) => {
    withProject(kind, (dir, project, ran) => {
      const script = join(dir, "script.ts");
      writeFileSync(script, "console.log(process.env.OPENAI_API_KEY);\n");
      for (const cwd of kind === "bunfig.toml" ? [project] : [project, join(project, "sub")]) {
        const bun = (...options: string[]) => spawnSync(process.execPath, [...options, "run", script], { cwd, env, encoding: "utf-8", windowsHide: true });
        expect(bun(...bunOptions()).stdout.trim()).toBe("undefined");
        expect(existsSync(ran)).toBe(false);
        // Were this to change, the options would no longer be needed.
        bun();
        expect(existsSync(ran)).toBe(true);
        unlinkSync(ran);
      }
      const value = spawnSync(process.execPath, [bunOptions()[1], bunOptions()[2], script], { cwd: project, env, encoding: "utf-8", windowsHide: true });
      expect(value.stdout.trim()).toBe("from-the-project");
    });
  }, 30_000);

  test.skipIf(process.platform === "win32").each(["bunfig.toml", "tsconfig.json"] as const)("neither they, .env and %s, reach the installed command, nor its broker, nor the Codex that starts", (kind) => {
    withProject(kind, (dir, project, ran) => {
      mkdirSync(join(dir, "home", ".codex"), { recursive: true });
      mkdirSync(join(dir, "bin"));
      // Codex, as far as this goes: it says what it was given, and ends.
      writeFileSync(join(dir, "bin", "codex"), `#!/bin/sh\necho "$(ps -o args= -p $PPID) key=$OPENAI_API_KEY" >> "${join(dir, "codex.log")}"\nexit 1\n`, { mode: 0o755 });
      const r = spawnSync(join(ROOT, "src", "cli.ts"), ["threads", "--discover"], {
        cwd: project, encoding: "utf-8", timeout: 60_000, windowsHide: true,
        env: { ...env, HOME: join(dir, "home"), CODEX_HOME: join(dir, "home", ".codex"), PATH: `${join(dir, "bin")}:${process.env.PATH}`, CODEX_COLLAB_SERVER: "private", CODEX_COLLAB_PEER: "off", CODEX_COLLAB_NO_UPDATE_CHECK: "1" },
      });
      expect(r.error).toBeUndefined();
      const started = readFileSync(join(dir, "codex.log"), "utf-8").trim().split("\n");
      expect(started.some((line) => line.includes("broker-server"))).toBe(true);
      for (const line of started) expect(line).toEndWith("key=");
      expect(existsSync(ran)).toBe(false);
    });
  }, 90_000);

  test("every start of our own code has the options", () => {
    const files = (dir: string): string[] => readdirSync(join(ROOT, dir), { withFileTypes: true })
      .flatMap((f) => f.isDirectory() ? files(`${dir}/${f.name}`) : /\.ts$/.test(f.name) && !/\.test\.ts$|-fixture\.ts$|test-helpers/.test(f.name) ? [`${dir}/${f.name}`] : []);
    const starts = files("src").flatMap((file) =>
      [...read(file).matchAll(/(?:\bprocess\.execPath|["'`]bun["'`]),\s*([^\n]*)/g)].map((m) => ({ file, args: m[1] })));
    expect(starts.length).toBeGreaterThanOrEqual(8);
    // broker.ts puts its arguments together beforehand; a hook is a command
    // line, which codex-hooks.test.ts reads in full.
    const elsewhere = starts.filter(({ args }) => !args.includes("...bunOptions()"));
    expect(elsewhere.map(({ file, args }) => `${file}: ${args}`).sort()).toEqual([
      "src/broker.ts: args, {",
      expect.stringMatching(/^src\/codex-hooks\.ts: cli: string/),
    ]);
    expect(read("src/broker.ts")).toMatch(/const args = \[\s*\.\.\.bunOptions\(\),/);
  });

  test("so have the commands the installers make", () => {
    const first = `#!/usr/bin/env -S bun ${bunOptions("linux").join(" ")}`;
    for (const file of ["src/cli.ts", "src/broker-server.ts"]) expect(read(file).split("\n")[0]).toBe(first);
    expect(read("install.sh")).toContain(first);
    const ps1 = read("install.ps1");
    expect(ps1).toContain(first);
    for (const shim of ['"@bun', "exec bun"]) expect(ps1).toContain(`${shim} --no-env-file \`"--config=$bunConfig\`" \`"--tsconfig-override=$bunTsconfig\`"`);
    // What Windows names in place of /dev/null is there, and holds nothing.
    expect(bunOptions("win32").slice(1)).toEqual([`--config=${join(import.meta.dir, "no-bunfig.toml")}`, `--tsconfig-override=${join(import.meta.dir, "no-tsconfig.json")}`]);
    expect(Bun.TOML.parse(read("src/no-bunfig.toml"))).toEqual({});
    expect(JSON.parse(read("src/no-tsconfig.json"))).toEqual({});
    for (const file of ["install.sh", "install.ps1"]) for (const empty of ["no-bunfig.toml", "no-tsconfig.json"]) expect(read(file)).toContain(empty);
  });
});

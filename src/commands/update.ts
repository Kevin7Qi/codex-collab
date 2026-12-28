// src/commands/update.ts — skill sync/render and self-update command handlers
//
// Consent model: every write here (the installed SKILL.md, the skill bundle
// itself) happens only behind --yes or an interactive y/N. A non-interactive
// invocation without --yes prints exactly what would change and exits 1 —
// that invocation IS the "show me first" step for an agent-driven session.

import { basename, dirname, join } from "path";
import { homedir } from "os";
import { spawnSync } from "child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "fs";
import { bunOptions } from "../bun-options";
import { config } from "../config";
import { acquireLockSync } from "../lock";
import {
  codexRuleEnabled,
  codexRulesInstallPath,
  expectedCodexRules,
  installedCodexRules,
  codexSkillInstallDir,
  codexSkillTakesEffect,
  expectedCodexSkillMd,
  expectedSkillMd,
  installedCodexSkillMd,
  installedSkillMd,
  ownsWindowsCodexSkill,
  recordWindowsCodexSkill,
  skillInstallDir,
  unifiedDiff,
} from "../skill";
import {
  REMOTE_CHECK_INTERVAL_MS,
  REPO_SLUG,
  type ReleaseInfo,
  compareVersions,
  fetchLatestRelease,
  loadUpdateState,
  releaseDownloadBase,
  saveUpdateState,
  updateStateFile,
} from "../update";
import { die, parseOptions, requireConsent } from "./shared";

// ---------------------------------------------------------------------------
// skill render | sync
// ---------------------------------------------------------------------------

export async function handleSkill(args: string[]): Promise<void> {
  const renderUsage = "Usage: codex-collab skill render --host claude|codex";
  const hosts = "  claude: Claude Code loads the skill to work with Codex\n  codex: Codex loads the skill to work with Claude Code";
  const usage = `${renderUsage}\n       codex-collab skill sync [--yes]\n${hosts}`;
  const { positional, options } = parseOptions(args, { allowSkillHost: true, usage });
  const sub = positional[0];

  if (sub === "render") {
    const host = options.skillHost;
    const expectedLength = args.some(arg => arg.startsWith("--host=")) ? 2 : 3;
    const argCount = args.at(-1) === "--" ? args.length - 1 : args.length;
    if (positional.length !== 1 || !args.includes("render") || argCount !== expectedLength || (host !== "claude" && host !== "codex")) {
      die(`Choose exactly one supported host.\n${renderUsage}\n${hosts}`);
    }
    process.stdout.write(host === "codex" ? expectedCodexSkillMd() : expectedSkillMd());
    return;
  }

  // Exactly one positional: a trailing token here is a mistake worth failing
  // on — notably `--yes=false`, which parseOptions expands into `--yes` (set!)
  // plus a stray "false" positional; silently ignoring it would treat an
  // explicitly withheld consent as granted.
  if (positional.length > 1) {
    die(`Unexpected argument: ${positional[1]}\n${usage}`);
  }

  if (sub !== "sync") {
    die(`Unknown skill subcommand: ${sub ?? "(none)"}\n${usage}`);
  }

  if (options.skillHost !== null) {
    die("--host applies to `skill render`; `skill sync` covers every file codex-collab installs.");
  }
  if (options.claude) die(`Unknown option: --claude\n${usage}`);
  const dir = skillInstallDir();
  if (!existsSync(dir)) {
    die(`No installed skill at ${dir} — run the installer first (install.sh / install.ps1).`);
  }

  // Two files, one consent: Claude's skill (must already be installed) and
  // Codex's (created when missing — installs that predate it have none).
  const normalize = (s: string) => s.replace(/\r\n/g, "\n");
  const targets: Array<{ label: string; dir: string; file: string; expected: string; installed: string | null; create: boolean; effect: string }> = [
    { label: "SKILL.md", dir, file: "SKILL.md", expected: expectedSkillMd(), installed: installedSkillMd(dir), create: false, effect: "Claude Code reads it the next time it loads the skill; a session that has loaded it already keeps the old text until it loads it again" },
  ];
  const installedCodex = installedCodexSkillMd();
  const codexTarget = { label: "Codex SKILL.md", dir: codexSkillInstallDir(), file: "SKILL.md", expected: expectedCodexSkillMd(), installed: installedCodex, create: true, effect: codexSkillTakesEffect(installedCodex, expectedCodexSkillMd()) };
  targets.push(codexTarget);
  // The exec-policy rule only for a user who opted in (config codex-rule on).
  if (codexRuleEnabled()) {
    const rules = codexRulesInstallPath();
    targets.push({ label: "Codex rule", dir: dirname(rules), file: basename(rules), expected: expectedCodexRules(), installed: installedCodexRules(rules), create: true, effect: "Codex runs `codex-collab send` and `peers stop` without asking; takes effect in new Codex sessions" });
  }
  // Up-to-date is content equality (same normalization as the drift notice),
  // NOT diff emptiness: a drift in line endings or the end-of-file newline
  // produces an empty line diff, and deciding by the diff would leave the
  // staleness notice firing forever with sync claiming nothing to do.
  const stale = targets.filter((t) => t.installed === null || normalize(t.installed) !== normalize(t.expected));
  if (stale.length === 0) {
    console.log(`Installed ${targets.map((t) => t.label).join(", ")} ${targets.length === 1 ? "is" : "are"} already up to date.`);
    return;
  }
  for (const t of stale) {
    const where = join(t.dir, t.file);
    if (t.installed === null) console.log(`${t.label} is not installed — it will be created at ${where}:\n`);
    else console.log(`${t.label} at ${where}:\n`);
    console.log(
      unifiedDiff(t.installed ?? "", t.expected, `${t.label} (installed)`, `${t.label} (regenerated)`) ||
      "(no visible line changes — line-ending or end-of-file whitespace difference)",
    );
    console.log("");
  }
  requireConsent(
    options.yes,
    stale.length === 1 ? `Apply these changes to the installed ${stale[0].label}?` : "Apply these changes to the installed files above?",
    "Review the diff above with the user, then re-run 'codex-collab skill sync --yes' to apply.",
  );
  // Serialize with self-update: an installer running concurrently replaces
  // the whole skill dir, so an unguarded sync could fail its rename mid-swap
  // or overwrite the freshly installed SKILL.md with stale content. Every
  // released binary that has `skill sync` also takes this lock.
  mkdirSync(config.dataDir, { recursive: true });
  let releaseLock: () => void;
  try {
    releaseLock = acquireLockSync(join(config.dataDir, "update.lock"), {
      maxAttempts: 2,
      staleThresholdMs: 15 * 60_000,
    });
  } catch {
    die("A codex-collab update is in progress — retry 'skill sync' after it finishes.");
  }
  try {
    // Revalidate EVERY target under the lock before writing any: the diffs
    // above may predate an interactive wait at the consent prompt, during
    // which another sync or an update can have replaced a file — writing
    // the stale plan would overwrite newer content (throw, not die: the
    // lock must release via finally). Directories are created up front for
    // the same reason: a target that cannot be created must fail before
    // its sibling is written and reported updated.
    for (const t of stale) {
      let now: string | null = null;
      try { now = readFileSync(join(t.dir, t.file), "utf-8"); } catch { now = null; }
      if (now !== t.installed) {
        throw new Error(
          `The installed ${t.label} changed while waiting for confirmation — re-run 'codex-collab skill sync' to review the current diff.`,
        );
      }
      if (t.create) {
        try {
          mkdirSync(t.dir, { recursive: true });
        } catch (e) {
          throw new Error(`Could not create ${t.dir} for the ${t.label}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
    for (const t of stale) {
      // Write-then-rename: a straight write truncates first, so a failure
      // mid-write (disk full) would leave the installed skill broken.
      const target = join(t.dir, t.file);
      const recordOwnership = process.platform === "win32" && t === codexTarget && (
        ownsWindowsCodexSkill(t.dir) || (t.installed === null && lstatSync(t.dir).isDirectory()
          && !lstatSync(target, { throwIfNoEntry: false }))
      );
      const tmp = join(t.dir, `.${t.file}.tmp-${process.pid}`);
      try {
        writeFileSync(tmp, t.expected);
        renameSync(tmp, target);
      } catch (e) {
        rmSync(tmp, { force: true });
        throw e;
      }
      if (recordOwnership) recordWindowsCodexSkill(t.dir, t.expected);
      console.log(`Updated ${target} — ${t.effect}.`);
    }
  } finally {
    releaseLock();
  }
}

// ---------------------------------------------------------------------------
// update
// ---------------------------------------------------------------------------

export async function handleUpdate(args: string[]): Promise<void> {
  const { positional, options } = parseOptions(args);
  if (positional.length > 0) {
    die(`Unexpected argument: ${positional[0]}\nUsage: codex-collab update [--check|--skip|--yes]`);
  }

  if (options.skip) return skipLatest();

  console.log(`Current version: ${config.clientVersion}`);
  console.log(`Checking ${REPO_SLUG} for the latest release...`);
  let release: ReleaseInfo | null;
  try {
    release = await fetchLatestRelease();
  } catch (e) {
    die(`Could not check for updates: ${e instanceof Error ? e.message : String(e)}`);
  }
  // Cache what we learned — including the check timestamps, so the passive
  // path doesn't immediately re-fetch what this command just fetched.
  const stampNow = new Date().toISOString();
  if (!release) {
    // A previously cached release may have been withdrawn — clear it so
    // passive notices stop advertising a version update can't install.
    try {
      const state = loadUpdateState();
      state.lastRemoteCheck = stampNow;
      state.lastSuccessAt = stampNow;
      delete state.latestVersion;
      delete state.latestUrl;
      saveUpdateState(state);
    } catch {
      // cache only — not worth failing the command over
    }
    console.log(`No releases published yet at https://github.com/${REPO_SLUG}/releases.`);
    return;
  }

  try {
    const state = loadUpdateState();
    state.lastRemoteCheck = stampNow;
    state.lastSuccessAt = stampNow;
    state.latestVersion = release.version;
    state.latestUrl = release.url;
    saveUpdateState(state);
  } catch {
    // cache only — not worth failing the command over
  }

  if (compareVersions(release.version, config.clientVersion) <= 0) {
    console.log(`Already up to date (latest release: ${release.tag}).`);
    return;
  }

  console.log(`\nUpdate available: ${config.clientVersion} → ${release.version}`);
  console.log(`Release page: ${release.url}`);
  if (release.notes) console.log(`\n${release.notes}\n`);

  if (options.check) return;

  // The installers hard-code the default skill dir; under the override the
  // before/after checks would read one copy while the installer writes
  // another — "success" against the wrong installation. (--check and --skip
  // never install, so they stay usable with the override.)
  if (process.env.CODEX_COLLAB_SKILL_DIR) {
    die("CODEX_COLLAB_SKILL_DIR is set, but self-update always installs to the default location — unset it, or update manually with the installer.");
  }

  // Dev installs are a working repo — updating over git preserves local work.
  if (isDevInstall()) {
    die("This is a dev install (symlinked into a working repo). Update with git in that repo, then re-run ./install.sh --dev.");
  }

  requireConsent(
    options.yes,
    `Download ${release.tag}, build, and reinstall now?`,
    "Confirm with the user, then re-run 'codex-collab update --yes'.",
  );

  // Serialize installs: two concurrent updates would clobber each other's
  // work dir and interleave installer copies into the live skill dir. Fail
  // fast on contention; a crashed holder goes stale after 15 minutes.
  // maxAttempts 2, not 1: breaking a stale lock happens AFTER an attempt's
  // open, so the retry is what acquires the freed lock in the same
  // invocation instead of just cleaning up and reporting contention.
  mkdirSync(config.dataDir, { recursive: true });
  let releaseLock: () => void;
  try {
    releaseLock = acquireLockSync(join(config.dataDir, "update.lock"), {
      maxAttempts: 2,
      staleThresholdMs: 15 * 60_000,
    });
  } catch {
    die("Another codex-collab update appears to be in progress — wait for it to finish and retry (a crashed update unlocks itself after 15 minutes).");
  }
  try {
    // Revalidate under the lock: this process may have sat at the consent
    // prompt while another updater installed a newer release — proceeding
    // would downgrade it to the tag fetched before the prompt.
    const installedNow = installedBinaryVersion();
    if (installedNow && compareVersions(installedNow, release.version) >= 0) {
      console.log(`Another process already updated to ${installedNow} — nothing to do.`);
      return;
    }
    await downloadAndInstall(release);
  } finally {
    releaseLock();
  }
}

/** Version reported by the INSTALLED binary (not this process — after a
 *  concurrent update they differ). Null when it can't be determined; callers
 *  fail open, which just means no better than today's behavior. */
function installedBinaryVersion(): string | null {
  try {
    const bin = join(skillInstallDir(), "scripts", "codex-collab");
    if (!existsSync(bin)) return null;
    const r = spawnSync("bun", [...bunOptions(), bin, "version"], { encoding: "utf-8", timeout: 15_000, windowsHide: true });
    const match = (r.stdout ?? "").match(/codex-collab\s+(\d+\.\d+\.\d+)/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

function isDevInstall(): boolean {
  try {
    return lstatSync(join(skillInstallDir(), "scripts", "codex-collab")).isSymbolicLink();
  } catch {
    return false;
  }
}

async function skipLatest(): Promise<void> {
  const stateFile = updateStateFile();
  const state = loadUpdateState(stateFile);
  let latest = state.latestVersion;

  // Refresh unless the cache is fresh: --skip mutes the CURRENT latest
  // release, and an old cache may predate a newer one. Freshness comes from
  // lastSuccessAt, NOT lastRemoteCheck — the latter stamps attempts (it is
  // written before the passive fetch even resolves), so it can be recent
  // while latestVersion is days old. If GitHub is unreachable but a cached
  // release exists, mute that and say so — a user acting on a just-seen
  // notice shouldn't be blocked by being offline.
  const last = state.lastSuccessAt ? Date.parse(state.lastSuccessAt) : NaN;
  const cacheFresh = !Number.isNaN(last) && Date.now() - last <= REMOTE_CHECK_INTERVAL_MS;
  if (!latest || !cacheFresh) {
    let release: ReleaseInfo | null = null;
    let fetchError: string | null = null;
    try {
      release = await fetchLatestRelease();
    } catch (e) {
      fetchError = e instanceof Error ? e.message : String(e);
    }
    if (fetchError === null) {
      state.lastRemoteCheck = new Date().toISOString();
      state.lastSuccessAt = state.lastRemoteCheck;
      if (!release) {
        delete state.latestVersion;
        delete state.latestUrl;
        saveUpdateState(state, stateFile);
        die("No releases published yet — nothing to skip.");
      }
      latest = release.version;
      state.latestVersion = latest;
      state.latestUrl = release.url;
    } else if (latest) {
      console.error(`[codex-collab] Could not reach GitHub (${fetchError}) — muting the last known release ${latest} instead.`);
    } else {
      die(`Could not check for updates: ${fetchError}`);
    }
  }
  if (compareVersions(latest, config.clientVersion) <= 0) {
    saveUpdateState(state, stateFile);
    console.log(`Already up to date (${config.clientVersion}) — nothing to skip.`);
    return;
  }
  state.mutedVersion = latest;
  saveUpdateState(state, stateFile);
  console.log(`Muted update notices up to ${latest}. A later release will notify again.`);
}

/** Download the pinned tag tarball, build locally via the release's own
 *  installer, and report the SKILL.md delta the update applied.
 *  Failures THROW (never die/process.exit): the caller holds the update
 *  lock and its finally must run, and process.exit would skip it. */
async function downloadAndInstall(release: ReleaseInfo): Promise<void> {
  let workDir = join(config.dataDir, "updates", release.tag);
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch {
    // A leftover dir can be held open on Windows (see the cleanup note
    // below) — fall back to a unique sibling rather than failing the update.
    workDir = `${workDir}-${process.pid}`;
    rmSync(workDir, { recursive: true, force: true });
  }
  mkdirSync(workDir, { recursive: true });
  const tarball = join(workDir, "source.tar.gz");
  const url = `${releaseDownloadBase()}/${REPO_SLUG}/archive/refs/tags/${release.tag}.tar.gz`;

  console.log(`Downloading ${url}`);
  const res = await fetch(url, {
    headers: { "User-Agent": config.clientName },
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status} for ${url}`);
  writeFileSync(tarball, new Uint8Array(await res.arrayBuffer()));

  const tar = Bun.spawnSync(["tar", "-xzf", tarball, "-C", workDir], {
    stdout: "inherit",
    stderr: "inherit",
    windowsHide: true,
  });
  if (tar.exitCode !== 0) throw new Error("Could not extract the release tarball (is 'tar' on PATH?).");
  const extracted = readdirSync(workDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  if (extracted.length !== 1) throw new Error(`Unexpected tarball layout under ${workDir}`);
  const srcDir = join(workDir, extracted[0].name);

  const before = installedSkillMd() ?? "";

  console.log(`\nRunning the ${release.tag} installer...\n`);
  const installer =
    process.platform === "win32"
      ? ["powershell", "-ExecutionPolicy", "Bypass", "-File", join(srcDir, "install.ps1")]
      : ["bash", join(srcDir, "install.sh")];
  // cwd must be OUTSIDE workDir: the installer scripts resolve their own
  // location from $0/$MyInvocation (cwd-independent), but their final health
  // check spawns a detached broker that INHERITS this cwd — and Windows
  // refuses to rm a directory that is a live process's cwd (EBUSY), which
  // failed the whole update after a successful install.
  const run = Bun.spawnSync(installer, { cwd: homedir(), stdout: "inherit", stderr: "inherit", windowsHide: true });
  if (run.exitCode !== 0) {
    throw new Error(`Installer exited with code ${run.exitCode} — the previous install may still be in place.`);
  }

  const after = installedSkillMd() ?? "";
  const diff = unifiedDiff(
    before,
    after,
    `SKILL.md (${config.clientVersion})`,
    `SKILL.md (${release.version})`,
  );
  console.log("");
  if (diff) {
    console.log("SKILL.md changes applied by this update:\n");
    console.log(diff);
  } else {
    console.log("SKILL.md is unchanged by this update.");
  }

  // Best-effort cleanup — a failure here must never fail a COMPLETED update
  // (this fired as a fatal EBUSY on Windows when a lingering process held
  // the dir, reporting failure after a successful install).
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch (e) {
    console.error(
      `Note: could not remove the update work dir (${e instanceof Error ? e.message : String(e)}) — safe to delete later: ${workDir}`,
    );
  }

  // No broker sweep here: killing brokers races commands that connected but
  // haven't recorded a run yet. Instead, brokers carry the version that
  // spawned them (BrokerState.version) and NEW clients bypass mismatched
  // brokers with a direct connection — unfed, an old broker's idle timeout
  // retires it while any in-flight turn finishes undisturbed.
  console.log(
    "\nBrokers from the previous version are bypassed from now on and retire on idle; in-flight runs finish undisturbed.",
  );
  console.log(`Updated to ${release.version}. Claude Code reads the new skill the next time it loads it.`);
}

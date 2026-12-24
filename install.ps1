#Requires -Version 5.1
<#
.SYNOPSIS
    Install codex-collab on Windows.
.PARAMETER Dev
    Symlink source files for live development instead of building.
#>
param(
    [switch]$Dev,
    [switch]$Help
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$SkillDir = Join-Path $env:USERPROFILE ".claude\skills\codex-collab"
$BinDir = Join-Path $env:USERPROFILE ".local\bin"

function Show-Usage {
    Write-Host "Usage: powershell -File install.ps1 [-Dev]"
    Write-Host ""
    Write-Host "  (default)  Build and copy a self-contained skill directory"
    Write-Host "  -Dev       Symlink source files for live development"
}

if ($Help) {
    Show-Usage
    exit 0
}

# Check prerequisites
$missing = @()
if (-not (Get-Command bun -ErrorAction SilentlyContinue)) { $missing += "bun" }
if (-not (Get-Command codex -ErrorAction SilentlyContinue)) { $missing += "codex" }

if ($missing.Count -gt 0) {
    Write-Host "Missing prerequisites: $($missing -join ', ')"
    Write-Host "  bun:   https://bun.sh/"
    Write-Host "  codex: npm install -g @openai/codex"
    exit 1
}

$isUpgrade = Test-Path $SkillDir
$installAction = if ($isUpgrade) { "Updating existing" } else { "Installing new" }
$installDone = if ($isUpgrade) { "Updated" } else { "Installed" }

# An older Bun fails in ways nobody would trace back to Bun; say so now.
# Bun reads files of the folder it is started in, which may be any project of
# the user's: see src\bun-options.ts
$bunOptions = @("--no-env-file", "--config=$(Join-Path $RepoDir 'src\no-bunfig.toml')", "--tsconfig-override=$(Join-Path $RepoDir 'src\no-tsconfig.json')")
& bun @bunOptions (Join-Path $RepoDir "scripts\check-bun.ts")
if ($LASTEXITCODE -ne 0) { exit 1 }

# Install dependencies
Write-Host "Installing dependencies..."
Push-Location $RepoDir
try {
    bun install
    if ($LASTEXITCODE -ne 0) { throw "'bun install' failed with exit code $LASTEXITCODE" }
} catch {
    Write-Host "Error: $_"
    exit 1
} finally {
    Pop-Location
}

# ---------------------------------------------------------------------------
# Generate SKILL.md with injected template table
# ---------------------------------------------------------------------------

# SKILL.md generation lives in the CLI itself (`skill render`: embedded
# SKILL.md source + current template table) so the installers and
# `codex-collab skill sync` share one implementation.
#
function Generate-SkillMd {
    param([string]$Entry, [string]$OutPath, [switch]$Codex)
    # PowerShell 5.1 decodes captured native stdout with the CONSOLE code page,
    # which mojibakes SKILL.md's non-ASCII on non-UTF-8 hosts — force UTF-8
    # around the capture and restore afterwards.
    $prevEncoding = [Console]::OutputEncoding
    try {
        [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
        $skillHost = if ($Codex) { "codex" } else { "claude" }
        $lines = & bun @bunOptions $Entry skill render --host $skillHost
        if ($LASTEXITCODE -ne 0) { throw "'skill render' failed with exit code $LASTEXITCODE" }
    } finally {
        [Console]::OutputEncoding = $prevEncoding
    }
    [System.IO.File]::WriteAllText($OutPath, (($lines -join "`n") + "`n"), [System.Text.UTF8Encoding]::new($false))
}

if ($Dev) {
    Write-Host "$installAction dev install at $SkillDir (symlinks)..."
    Write-Host "Note: Symlinks on Windows may require Developer Mode or elevated privileges."

    # Create skill directory
    New-Item -ItemType Directory -Path (Join-Path $SkillDir "scripts") -Force | Out-Null

    # Generate SKILL.md with template table (can't inject into a symlink)
    Generate-SkillMd -Entry (Join-Path $RepoDir "src\cli.ts") -OutPath (Join-Path $SkillDir "SKILL.md")
    $skillEntry = Join-Path $RepoDir "src\cli.ts"

    # Symlink skill files (requires Developer Mode or elevated privileges)
    $links = @(
        @{ Path = (Join-Path $SkillDir "scripts\codex-collab"); Target = (Join-Path $RepoDir "src\cli.ts") }
        @{ Path = (Join-Path $SkillDir "scripts\broker-server"); Target = (Join-Path $RepoDir "src\broker-server.ts") }
        @{ Path = (Join-Path $SkillDir "LICENSE.txt"); Target = (Join-Path $RepoDir "LICENSE") }
    )

    foreach ($link in $links) {
        if (Test-Path $link.Path) { Remove-Item $link.Path -Force }
        try {
            New-Item -ItemType SymbolicLink -Path $link.Path -Target $link.Target -Force | Out-Null
        } catch {
            Write-Host ""
            Write-Host "Error: Cannot create symlinks. Dev mode requires one of:"
            Write-Host "  1. Enable Developer Mode: Settings > Update & Security > For developers"
            Write-Host "  2. Run this script in an elevated (Administrator) terminal"
            Write-Host ""
            Write-Host "Alternatively, use build mode (without -Dev) which does not need symlinks."
            exit 1
        }
    }
    Write-Host "$installDone dev skill at $SkillDir"

    $shimTarget = Join-Path $RepoDir "src\cli.ts"

} else {
    Write-Host "$installAction install at $SkillDir..."
    Write-Host "Building..."

    # Build bundled JS
    $skillBuild = Join-Path $RepoDir "skill\codex-collab"
    if (Test-Path $skillBuild) { Remove-Item $skillBuild -Recurse -Force }
    New-Item -ItemType Directory -Path (Join-Path $skillBuild "scripts") -Force | Out-Null

    # Build CLI and broker server
    $cliBuild = Join-Path $skillBuild "scripts\codex-collab"
    $brokerBuild = Join-Path $skillBuild "scripts\broker-server"
    Push-Location $RepoDir
    try {
        bun build (Join-Path $RepoDir "src\cli.ts") --outfile $cliBuild --target bun
        if ($LASTEXITCODE -ne 0) { throw "'bun build cli' failed with exit code $LASTEXITCODE" }
        bun build (Join-Path $RepoDir "src\broker-server.ts") --outfile $brokerBuild --target bun
        if ($LASTEXITCODE -ne 0) { throw "'bun build broker-server' failed with exit code $LASTEXITCODE" }
    } catch {
        Write-Host "Error: $_"
        exit 1
    } finally {
        Pop-Location
    }

    # Prepend shebangs if missing (needed for Unix execution; harmless on Windows with Bun)
    foreach ($built in @($cliBuild, $brokerBuild)) {
        $content = Get-Content $built -Raw
        if (-not $content.StartsWith("#!/")) {
            [System.IO.File]::WriteAllText($built, "#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null`n" + $content, [System.Text.UTF8Encoding]::new($false))
        }
    }

    # Copy prompts BEFORE rendering — `skill render` resolves built-in
    # templates relative to the built binary (scripts\prompts)
    Copy-Item (Join-Path $RepoDir "src\prompts") (Join-Path $skillBuild "scripts\prompts") -Recurse

    # The empty files the shims name: see src\bun-options.ts
    foreach ($empty in @("no-bunfig.toml", "no-tsconfig.json")) {
        Copy-Item (Join-Path $RepoDir "src\$empty") (Join-Path $skillBuild "scripts\$empty")
    }

    # Generate SKILL.md with injected template table, copy LICENSE
    Generate-SkillMd -Entry $cliBuild -OutPath (Join-Path $skillBuild "SKILL.md")
    Copy-Item (Join-Path $RepoDir "LICENSE") (Join-Path $skillBuild "LICENSE.txt")

    # Install skill
    if (Test-Path $SkillDir) { Remove-Item $SkillDir -Recurse -Force }
    New-Item -ItemType Directory -Path (Split-Path $SkillDir) -Force | Out-Null
    Copy-Item $skillBuild $SkillDir -Recurse
    Write-Host "$installDone skill at $SkillDir"

    $shimTarget = Join-Path $SkillDir "scripts\codex-collab"
    $skillEntry = $shimTarget
}

$codexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE ".codex" }
$codexSkillPath = if ($env:CODEX_COLLAB_CODEX_SKILL_DIR) {
    $env:CODEX_COLLAB_CODEX_SKILL_DIR
} else {
    Join-Path $codexHome "skills\claude-collab"
}
$codexSkillDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($codexSkillPath)
$codexSkillFile = Join-Path $codexSkillDir "SKILL.md"
if (Get-Item -LiteralPath $codexSkillFile -Force -ErrorAction SilentlyContinue) {
    Write-Host "Kept existing Codex skill at $codexSkillFile. To review and sync it, run 'codex-collab skill sync'."
} else {
    New-Item -ItemType Directory -Path $codexSkillDir -Force | Out-Null
    Generate-SkillMd -Entry $skillEntry -OutPath $codexSkillFile -Codex
    $ownership = @{
        path = $codexSkillFile
        sha256 = (Get-FileHash -LiteralPath $codexSkillFile -Algorithm SHA256).Hash.ToLowerInvariant()
    } | ConvertTo-Json -Compress
    $marker = Join-Path $codexSkillDir ".codex-collab-install.json"
    [System.IO.File]::WriteAllText($marker, $ownership, [System.Text.UTF8Encoding]::new($false))
}

# Create .cmd shim (CMD/PowerShell) and extensionless bash wrapper (Git Bash/MSYS2)
New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
# Bun is not to read the files of a project: see src\bun-options.ts
$bunConfig = Join-Path (Split-Path $shimTarget) "no-bunfig.toml"
$bunTsconfig = Join-Path (Split-Path $shimTarget) "no-tsconfig.json"
$cmdShim = Join-Path $BinDir "codex-collab.cmd"
[System.IO.File]::WriteAllText($cmdShim, "@bun --no-env-file `"--config=$bunConfig`" `"--tsconfig-override=$bunTsconfig`" `"$shimTarget`" %*`r`n", [System.Text.UTF8Encoding]::new($false))
$bashShim = Join-Path $BinDir "codex-collab"
[System.IO.File]::WriteAllText($bashShim, "#!/usr/bin/env bash`nexec bun --no-env-file `"--config=$bunConfig`" `"--tsconfig-override=$bunTsconfig`" `"$shimTarget`" `"`$@`"", [System.Text.UTF8Encoding]::new($false))
Write-Host "Created/updated binary shims at $BinDir"

# Add bin dir to user PATH if not already present
$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if ($userPath -notlike "*$BinDir*") {
    [Environment]::SetEnvironmentVariable("Path", "$BinDir;$userPath", "User")
    Write-Host "Added $BinDir to user PATH (permanent)."
}
# Update current session PATH
if ($env:Path -notlike "*$BinDir*") {
    $env:Path = "$BinDir;$env:Path"
}

# Verify and health check
Write-Host ""
codex-collab health
if ($LASTEXITCODE -ne 0) {
    Write-Host "Error: 'codex-collab health' failed. The installation may be broken."
    exit 1
}

# What the key accepts comes on stderr, which is not for here. Windows PowerShell
# takes a hidden stderr for an error, and would end the install over it.
$spawnTrust = & { $ErrorActionPreference = "Continue"; codex-collab config spawn-trust 2>$null }
if ($spawnTrust -match "not set") {
    Write-Host ""
    Write-Host "Folders you trust in Codex are not trusted in Claude Code by that; 'codex-collab config spawn-trust codex' carries it over"
}

$mode = if ($Dev) { "dev" } else { "build" }
Write-Host ""
Write-Host "Done ($mode mode). Open a new terminal, then run 'codex-collab --help' to get started."

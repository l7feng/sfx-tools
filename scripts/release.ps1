#requires -Version 5.1
<#
.SYNOPSIS
    Headless, low-priority release pipeline for SFX Tools (Windows PowerShell 5.1+).

.DESCRIPTION
    Steps: version sync -> frontend tests/build -> Rust tests -> release build ->
    artifact verification -> backup -> deploy stable -> shortcut check -> report.
    The script never launches the GUI and never kills a running SFX Tools process.
    Keep this file ASCII-only so Windows PowerShell 5.1 reads it correctly without a BOM.

.PARAMETER Version
    Optional target version (X.Y.Z). When supplied, package.json, package-lock.json
    (first two version fields), src-tauri/Cargo.toml, src-tauri/Cargo.lock (sfx-tools),
    src-tauri/tauri.conf.json and the README current-version line are synced first.

.PARAMETER Repo
    Repository root. Defaults to the parent directory of this script.

.PARAMETER StableDir
    Stable install directory. Defaults to D:\Apps\sfxtools\app.

.PARAMETER LogDir
    Directory for build/test logs and release-report.txt. Defaults to a timestamped
    folder under the system temp directory.

.PARAMETER SkipTests
    Skip frontend and Rust tests (for example when retrying a deploy after the stable
    exe was locked). Version and CHANGELOG checks still run.

.PARAMETER SkipDeploy
    Build and verify only; do not back up or touch StableDir.

.PARAMETER GitCommit
    When the repo is a git worktree, stage all changes, commit "release: vX.Y.Z" and
    create tag vX.Y.Z. Without .git the script skips and reports it (never git init).

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\scripts\release.ps1 -Version 0.2.0 -LogDir D:\Temp\sfx-release-0.2.0
#>
[CmdletBinding()]
param(
    [string]$Version = '',
    [string]$Repo = '',
    [string]$StableDir = 'D:\Apps\sfxtools\app',
    [string]$LogDir = '',
    [switch]$SkipTests,
    [switch]$SkipDeploy,
    [switch]$GitCommit
)

$ErrorActionPreference = 'Stop'
$script:Utf8NoBom = [System.Text.UTF8Encoding]::new($false)
$script:Stamp = Get-Date -Format 'yyyyMMdd-HHmmss'

if (-not $Repo) { $Repo = Split-Path -Parent $PSScriptRoot }
if (-not $Repo) { throw 'Cannot determine repo root; pass -Repo.' }
$Repo = [IO.Path]::GetFullPath($Repo)
if (-not (Test-Path -LiteralPath (Join-Path $Repo 'src-tauri\tauri.conf.json'))) {
    throw "Not a SFX Tools repo: $Repo"
}
if (-not $LogDir) {
    $LogDir = Join-Path ([IO.Path]::GetTempPath()) ("sfx-release-{0}" -f $script:Stamp)
}
$LogDir = [IO.Path]::GetFullPath($LogDir)
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$script:ReportPath = Join-Path $LogDir 'release-report.txt'
[IO.File]::WriteAllText($script:ReportPath, '', $script:Utf8NoBom)

function Say {
    param([string]$Message = '')
    Write-Host $Message
    $script:Report.Add($Message) | Out-Null
    [IO.File]::AppendAllText($script:ReportPath, $Message + "`r`n", $script:Utf8NoBom)
}
$script:Report = New-Object 'System.Collections.Generic.List[string]'

function Read-Text {
    param([string]$Path)
    return [IO.File]::ReadAllText($Path, $script:Utf8NoBom)
}

function Write-Text {
    param([string]$Path, [string]$Text)
    [IO.File]::WriteAllText($Path, $Text, $script:Utf8NoBom)
}

function Replace-Pattern {
    param(
        [string]$Path,
        [string]$Pattern,
        [int]$Count,
        [string]$Replacement,
        [string]$Label
    )
    if (-not (Test-Path -LiteralPath $Path)) { throw "Missing version file: $Path" }
    $text = Read-Text $Path
    $rx = New-Object System.Text.RegularExpressions.Regex($Pattern)
    $found = $rx.Matches($text).Count
    if ($found -lt $Count) {
        throw ("Version pattern not found in {0} ({1}): needed {2}, found {3}" -f $Path, $Label, $Count, $found)
    }
    $updated = $rx.Replace($text, $Replacement, $Count)
    if ($updated -ne $text) {
        Write-Text $Path $updated
        Say ("[version] updated {0} ({1})" -f $Label, $Path)
    } else {
        Say ("[version] unchanged {0} ({1})" -f $Label, $Path)
    }
}

function Get-JsonVersion {
    param([string]$Path)
    $text = Read-Text $Path
    if ($text -match '"version"\s*:\s*"([^"]+)"') { return $Matches[1] }
    throw "Cannot read version from $Path"
}

function Test-Versions {
    param([string]$Expected)
    $pkg = Get-JsonVersion (Join-Path $Repo 'package.json')
    $conf = Get-JsonVersion (Join-Path $Repo 'src-tauri\tauri.conf.json')
    $cargoText = Read-Text (Join-Path $Repo 'src-tauri\Cargo.toml')
    $cargo = $null
    if ($cargoText -match '(?s)\[package\].*?\r?\nversion\s*=\s*"([^"]+)"') { $cargo = $Matches[1] }
    Say ("[version] package.json={0} Cargo.toml={1} tauri.conf.json={2}" -f $pkg, $cargo, $conf)
    if ($pkg -ne $Expected -or $cargo -ne $Expected -or $conf -ne $Expected) {
        throw ("Version mismatch: expected {0}, got package.json={1}, Cargo.toml={2}, tauri.conf.json={3}" -f $Expected, $pkg, $cargo, $conf)
    }
    $changelog = Read-Text (Join-Path $Repo 'CHANGELOG.md')
    $marker = '[' + $Expected + ']'
    if (-not $changelog.Contains($marker)) {
        throw "CHANGELOG.md has no [$Expected] entry; add the release notes before bumping/releasing."
    }
    Say ("[version] CHANGELOG.md contains {0}" -f $marker)
    $readme = Read-Text (Join-Path $Repo 'README.md')
    $readmeMarker = '`' + $Expected + '`'
    if (-not $readme.Contains($readmeMarker)) {
        throw ("README.md does not mention the current version {0} (expected backticked version)." -f $Expected)
    }
}

Say ("===== SFX Tools release {0} =====" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
Say ("repo={0}" -f $Repo)
Say ("stable_dir={0}" -f $StableDir)
Say ("log_dir={0}" -f $LogDir)

# ---------------------------------------------------------------- version sync
if ($Version) {
    if ($Version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+$') {
        throw "Invalid -Version '$Version' (expected X.Y.Z)."
    }
    Say ("[version] target={0}" -f $Version)
    Replace-Pattern -Path (Join-Path $Repo 'package.json') -Pattern '("version"\s*:\s*")[^"]+(")' -Count 1 -Replacement ('${1}' + $Version + '${2}') -Label 'package.json'
    Replace-Pattern -Path (Join-Path $Repo 'src-tauri\tauri.conf.json') -Pattern '("version"\s*:\s*")[^"]+(")' -Count 1 -Replacement ('${1}' + $Version + '${2}') -Label 'tauri.conf.json'
    Replace-Pattern -Path (Join-Path $Repo 'src-tauri\Cargo.toml') -Pattern '(?s)(\[package\]\s*\r?\nname\s*=\s*"sfx-tools"\s*\r?\nversion\s*=\s*")[^"]+(")' -Count 1 -Replacement ('${1}' + $Version + '${2}') -Label 'Cargo.toml'
    Replace-Pattern -Path (Join-Path $Repo 'package-lock.json') -Pattern '("version"\s*:\s*")[^"]+(")' -Count 2 -Replacement ('${1}' + $Version + '${2}') -Label 'package-lock.json'
    Replace-Pattern -Path (Join-Path $Repo 'src-tauri\Cargo.lock') -Pattern '(?m)^(name = "sfx-tools"\r?\nversion = ")[^"]+(")' -Count 1 -Replacement ('${1}' + $Version + '${2}') -Label 'Cargo.lock'
    Replace-Pattern -Path (Join-Path $Repo 'README.md') -Pattern '`[0-9]+\.[0-9]+\.[0-9]+`' -Count 1 -Replacement ('`' + $Version + '`') -Label 'README.md current version'
} else {
    $Version = Get-JsonVersion (Join-Path $Repo 'package.json')
    Say ("[version] target={0} (from package.json)" -f $Version)
}
Test-Versions -Expected $Version

# ---------------------------------------------------------------- toolchain setup
$script:CargoHome = 'D:\Ai-Files\Tools\BuildEnv\sfx-tools-rust\cargo'
$script:RustupHome = 'D:\Ai-Files\Tools\BuildEnv\sfx-tools-rust\rustup'
$script:CargoExe = Join-Path $script:CargoHome 'bin\cargo.exe'
$script:VcVars = $null
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
if (Test-Path -LiteralPath $vswhere) {
    $install = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2>$null | Select-Object -First 1
    if ($install) {
        $candidate = Join-Path $install 'VC\Auxiliary\Build\vcvars64.bat'
        if (Test-Path -LiteralPath $candidate) { $script:VcVars = $candidate }
    }
}
if (-not $script:VcVars) {
    foreach ($candidate in @(
        'D:\Ai-Files\Tools\BuildEnv\vs2022-cpp\VC\Auxiliary\Build\vcvars64.bat',
        'C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat'
    )) {
        if (Test-Path -LiteralPath $candidate) { $script:VcVars = $candidate; break }
    }
}
if (-not $script:VcVars) { throw 'vcvars64.bat not found (vswhere and fallback paths failed).' }
if (-not (Test-Path -LiteralPath $script:CargoExe)) { throw "cargo.exe not found: $($script:CargoExe)" }
Say ("[env] vcvars={0}" -f $script:VcVars)

$npmCmd = (Get-Command npm.cmd -ErrorAction Stop).Source
Say ("[env] npm={0}" -f $npmCmd)
# licensing 互操作测试要真实 Python 3.12：沿用外部已设的 SFX_PYTHON312，否则用 py 启动器/标准安装位置探测。
if (-not $env:SFX_PYTHON312) {
    $pythonCandidates = @()
    $launcher = Get-Command py.exe -ErrorAction SilentlyContinue
    if ($launcher) {
        $resolved = & $launcher.Source -3.12 -c "import sys;print(sys.executable)" 2>$null
        if ($LASTEXITCODE -eq 0 -and $resolved) { $pythonCandidates += $resolved }
    }
    $pythonCandidates += @(
        (Join-Path $env:LOCALAPPDATA 'Programs/Python/Python312/python.exe'),
        (Join-Path $env:ProgramFiles 'Python312/python.exe')
    )
    foreach ($candidate in $pythonCandidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) { $env:SFX_PYTHON312 = $candidate; break }
    }
}
if ($env:SFX_PYTHON312) { Say ("[env] python312={0}" -f $env:SFX_PYTHON312) }
else { Say '[env] python312: not found; licensing interop tests will fail (set SFX_PYTHON312).' }

function Show-LogTail {
    param([string]$Path, [int]$Lines = 30)
    if (Test-Path -LiteralPath $Path) {
        Say ("---- tail {0} ----" -f $Path)
        $tail = @(Get-Content -LiteralPath $Path -Tail $Lines -ErrorAction SilentlyContinue)
        foreach ($line in $tail) { Say ([string]$line) }
    }
}

function Invoke-LowPriority {
    param(
        [string]$Name,
        [string]$CommandLine,
        [switch]$WithToolchain
    )
    $log = Join-Path $LogDir ("{0}.log" -f $Name)
    $err = Join-Path $LogDir ("{0}.err" -f $Name)
    $status = Join-Path $LogDir ("{0}.exit" -f $Name)
    $bat = Join-Path $LogDir ("{0}.cmd" -f $Name)
    Remove-Item -LiteralPath $log, $err, $status -ErrorAction SilentlyContinue
    $lines = New-Object 'System.Collections.Generic.List[string]'
    $lines.Add('@echo off')
    if ($WithToolchain) {
        $lines.Add(('call "{0}" >nul 2>&1' -f $script:VcVars))
        $lines.Add('if errorlevel 1 exit /b 91')
        $lines.Add(('set "CARGO_HOME={0}"' -f $script:CargoHome))
        $lines.Add(('set "RUSTUP_HOME={0}"' -f $script:RustupHome))
        $lines.Add('set "RUSTUP_TOOLCHAIN=1.99.1-x86_64-pc-windows-msvc"')
        $lines.Add('set "RUSTUP_AUTO_INSTALL=0"')
        $lines.Add(('set "PATH={0}\bin;%PATH%"' -f $script:CargoHome))
        $lines.Add('set "SW_FFMPEG_PATH="')
        $lines.Add('set "SOUND_WORKBENCH_FFMPEG="')
        if ($env:SFX_PYTHON312) { $lines.Add(('set "SFX_PYTHON312={0}"' -f $env:SFX_PYTHON312)) }
        $lines.Add('set "CARGO_TERM_COLOR=never"')
    }
    $lines.Add(('cd /d "{0}"' -f $Repo))
    $lines.Add(('{0} 1>"{1}" 2>"{2}"' -f $CommandLine, $log, $err))
    $lines.Add('if errorlevel 1 goto sfx_step_failed')
    $lines.Add(('echo 0 >"{0}"' -f $status))
    $lines.Add('exit /b 0')
    $lines.Add(':sfx_step_failed')
    $lines.Add(('echo 1 >"{0}"' -f $status))
    $lines.Add('exit /b 1')
    [IO.File]::WriteAllLines($bat, $lines, [System.Text.Encoding]::ASCII)

    Say ("[run] {0} ..." -f $Name)
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $p = Start-Process -FilePath 'cmd.exe' -ArgumentList @('/d', '/c', ('"{0}"' -f $bat)) -WorkingDirectory $LogDir -NoNewWindow -PassThru
    try { $p.PriorityClass = 'Idle' } catch { }
    $p.WaitForExit()
    $sw.Stop()
    $rc = $null
    if (Test-Path -LiteralPath $status) {
        $raw = ([IO.File]::ReadAllText($status)).Trim()
        if ($raw -match '^-?[0-9]+$') { $rc = [int]$raw }
    }
    if ($null -eq $rc) {
        if ($null -ne $p.ExitCode) { $rc = [int]$p.ExitCode } else { $rc = 1 }
    }
    Say ("[done] {0} exit={1} elapsed={2:n1}s log={3}" -f $Name, $rc, $sw.Elapsed.TotalSeconds, $log)
    return [pscustomobject]@{ Name = $Name; ExitCode = [int]$rc; Log = $log; Err = $err; Status = $status; Seconds = $sw.Elapsed.TotalSeconds }
}

function Assert-ExitZero {
    param($Result, [string]$Hint = '')
    if ($Result.ExitCode -ne 0) {
        Show-LogTail $Result.Log
        Show-LogTail $Result.Err
        if ($Hint) { Say $Hint }
        throw ("Step failed: {0} exit={1}" -f $Result.Name, $Result.ExitCode)
    }
}

# ---------------------------------------------------------------- tests
if (-not $SkipTests) {
    $fixtureDir = Join-Path $Repo 'build\s1-samples'
    $fixtureMarker = Join-Path $fixtureDir 'pcm-44100.wav'
    if (-not (Test-Path -LiteralPath $fixtureMarker)) {
        Say '[fixtures] build\s1-samples missing; running tools\generate-fixtures.ps1 ...'
        $fixtureLog = Join-Path $LogDir 'fixtures.log'
        $fixtureErr = Join-Path $LogDir 'fixtures.err'
        $fixtureStatus = Join-Path $LogDir 'fixtures.exit'
        $fixtureBat = Join-Path $LogDir 'fixtures.cmd'
        $gen = Join-Path $Repo 'tools\generate-fixtures.ps1'
        $genLines = @(
            '@echo off',
            ('powershell.exe -NoProfile -ExecutionPolicy Bypass -File "{0}" 1>"{1}" 2>"{2}"' -f $gen, $fixtureLog, $fixtureErr),
            'if errorlevel 1 goto sfx_fixture_failed',
            ('echo 0 >"{0}"' -f $fixtureStatus),
            'exit /b 0',
            ':sfx_fixture_failed',
            ('echo 1 >"{0}"' -f $fixtureStatus),
            'exit /b 1'
        )
        [IO.File]::WriteAllLines($fixtureBat, $genLines, [System.Text.Encoding]::ASCII)
        Remove-Item -LiteralPath $fixtureLog, $fixtureErr, $fixtureStatus -ErrorAction SilentlyContinue
        $gp = Start-Process -FilePath 'cmd.exe' -ArgumentList @('/d', '/c', ('"{0}"' -f $fixtureBat)) -WorkingDirectory $LogDir -NoNewWindow -PassThru
        try { $gp.PriorityClass = 'Idle' } catch { }
        $gp.WaitForExit()
        $grc = 1
        if (Test-Path -LiteralPath $fixtureStatus) {
            $raw = ([IO.File]::ReadAllText($fixtureStatus)).Trim()
            if ($raw -match '^-?[0-9]+$') { $grc = [int]$raw }
        }
        if ($grc -ne 0 -or -not (Test-Path -LiteralPath $fixtureMarker)) {
            Show-LogTail $fixtureLog
            Show-LogTail $fixtureErr
            throw 'Fixture generation failed; ensure ffmpeg/ffprobe are available in PATH.'
        }
        Say '[fixtures] generated build\s1-samples'
    }

    Say '===== FRONTEND TESTS ====='
    $r = Invoke-LowPriority -Name 'frontend-test' -CommandLine ('call "{0}" test' -f $npmCmd)
    if ($r.ExitCode -eq 0) { Say '[tests] frontend: passed (exit 0)' }
    Assert-ExitZero $r

    $r = Invoke-LowPriority -Name 'frontend-build' -CommandLine ('call "{0}" run build' -f $npmCmd)
    if ($r.ExitCode -eq 0) { Say '[tests] frontend build (tsc + vite): passed' }
    Assert-ExitZero $r

    Say '===== RUST TESTS ====='
    $r = Invoke-LowPriority -Name 'cargo-test' -WithToolchain -CommandLine ('"{0}" test --manifest-path src-tauri/Cargo.toml --no-fail-fast' -f $script:CargoExe)
    $lines = @()
    foreach ($f in @($r.Log, $r.Err)) {
        if (Test-Path -LiteralPath $f) { $lines += @(Get-Content -LiteralPath $f) }
    }
    $failedNames = @()
    foreach ($line in $lines) {
        if ($line -match '^test (\S+) \.\.\. FAILED\s*$') { $failedNames += $Matches[1] }
    }
    $failedNames = @($failedNames | Sort-Object -Unique)
    $summaryPassed = 0; $summaryFailed = 0; $summaryIgnored = 0; $seenSummary = $false
    foreach ($line in $lines) {
        if ($line -match 'test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored;') {
            $seenSummary = $true
            $summaryPassed += [int]$Matches[1]
            $summaryFailed += [int]$Matches[2]
            $summaryIgnored += [int]$Matches[3]
        }
    }
    Say ("[tests] rust: passed={0} failed={1} ignored={2}" -f $summaryPassed, $summaryFailed, $summaryIgnored)
    if ($failedNames.Count -gt 0) { Say ("[tests] rust failed names: {0}" -f ($failedNames -join ', ')) }
    if (-not $seenSummary) {
        Show-LogTail $r.Log
        Show-LogTail $r.Err
        throw ("Rust tests did not produce a result summary (exit={0})." -f $r.ExitCode)
    }
    if ($summaryFailed -ne $failedNames.Count) {
        Show-LogTail $r.Log
        Show-LogTail $r.Err
        throw ("Could not reconcile failed count: summary={0}, names={1}, exit={2}" -f $summaryFailed, $failedNames.Count, $r.ExitCode)
    }
    if ($failedNames.Count -gt 0) {
        Show-LogTail $r.Log
        Show-LogTail $r.Err
        throw ("Rust test failures: {0}" -f ($failedNames -join ', '))
    }
    Assert-ExitZero $r
} else {
    Say '[tests] skipped (-SkipTests)'
}

# ---------------------------------------------------------------- release build
Say '===== RELEASE BUILD ====='
$buildStart = Get-Date
$r = Invoke-LowPriority -Name 'release-build' -WithToolchain -CommandLine ('call "{0}" run tauri -- build --no-bundle' -f $npmCmd)
$buildLogText = ''
foreach ($f in @($r.Log, $r.Err)) {
    if (Test-Path -LiteralPath $f) { $buildLogText += [IO.File]::ReadAllText($f) + "`n" }
}
if ($r.ExitCode -ne 0) {
    Assert-ExitZero $r
}
if ($buildLogText -notmatch 'Finished `release` profile') {
    Show-LogTail $r.Err
    throw 'Release build log is missing "Finished `release` profile".'
}
if ($buildLogText -notmatch 'Built application at:') {
    Show-LogTail $r.Err
    throw 'Release build log is missing "Built application at:".'
}
$exe = Join-Path $Repo 'src-tauri\target\release\sfx-tools.exe'
if (-not (Test-Path -LiteralPath $exe)) { throw "Release artifact missing: $exe" }

# ---------------------------------------------------------------- verify artifact
$item = Get-Item -LiteralPath $exe
$sha = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
$vi = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($exe)
Say ("[artifact] path={0}" -f $exe)
Say ("[artifact] size={0} mtime={1} file_version={2} product_version={3}" -f $item.Length, $item.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss'), $vi.FileVersion, $vi.ProductVersion)
Say ("[artifact] sha256={0}" -f $sha)
if ($vi.FileVersion.Trim() -ne $Version -or $vi.ProductVersion.Trim() -ne $Version) {
    throw ("Artifact version mismatch: expected {0}, file={1}, product={2}" -f $Version, $vi.FileVersion, $vi.ProductVersion)
}
if ($item.LastWriteTime -lt $buildStart.AddSeconds(-2)) {
    Say ("[artifact] note: mtime predates this build start (cargo reused an up-to-date binary from {0})" -f $item.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss'))
}
$bytes = [IO.File]::ReadAllBytes($exe)
$latin1 = [System.Text.Encoding]::GetEncoding(28591)
$binaryText = $latin1.GetString($bytes)
$markers = @('storage.json', 'D:\Apps\sfxtools', 'waveform_preheat', 'catalog_drag_processed')
foreach ($marker in $markers) {
    if (-not $binaryText.Contains($marker)) { throw ("Release artifact is missing embedded marker: {0}" -f $marker) }
}
Say ("[artifact] markers ok: {0}" -f ($markers -join ', '))

# ---------------------------------------------------------------- deploy stable
$deployStatus = 'skipped(-SkipDeploy)'
$backupPath = ''
$shortcutSummary = 'not checked'
if (-not $SkipDeploy) {
    Say '===== DEPLOY STABLE ====='
    if (-not (Test-Path -LiteralPath $StableDir)) {
        New-Item -ItemType Directory -Force -Path $StableDir | Out-Null
        Say ("[deploy] created stable dir {0}" -f $StableDir)
    }
    $stableExe = Join-Path $StableDir 'SFX Tools.exe'
    $stableFull = [IO.Path]::GetFullPath($stableExe)

    $running = @()
    foreach ($proc in @(Get-Process -ErrorAction SilentlyContinue)) {
        try {
            if ($proc.Path -and ([IO.Path]::GetFullPath($proc.Path) -ieq $stableFull)) { $running += $proc }
        } catch { }
    }
    if ($running.Count -gt 0) {
        $pids = ($running | ForEach-Object { $_.Id }) -join ','
        throw ("Stable exe is in use (pid {0}). Close the stable SFX Tools window and rerun with -SkipTests. This script never kills user processes." -f $pids)
    }

    $oldHash = ''
    if (Test-Path -LiteralPath $stableExe) {
        $oldHash = (Get-FileHash -LiteralPath $stableExe -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($oldHash -ne $sha) {
            $bakBase = 'SFX Tools.exe.{0}.bak' -f (Get-Date -Format 'yyyyMMdd-HHmm')
            $backupPath = Join-Path $StableDir $bakBase
            $n = 2
            while (Test-Path -LiteralPath $backupPath) {
                $backupPath = Join-Path $StableDir ('SFX Tools.exe.{0}-{1}.bak' -f (Get-Date -Format 'yyyyMMdd-HHmm'), $n)
                $n++
            }
            Copy-Item -LiteralPath $stableExe -Destination $backupPath -Force
            Say ("[backup] {0} -> {1}" -f $stableExe, $backupPath)
            foreach ($old in @(Get-ChildItem -LiteralPath $StableDir -Filter 'SFX Tools.exe.*.bak' -File -ErrorAction SilentlyContinue)) {
                if ($old.FullName -ine $backupPath) {
                    Remove-Item -LiteralPath $old.FullName -Force
                    Say ("[backup] removed older backup in stable dir: {0}" -f $old.Name)
                }
            }
        } else {
            Say '[backup] stable exe already matches the new build; no backup needed'
        }
    }

    $tmpExe = Join-Path $StableDir ('SFX Tools.exe.new-{0}' -f $PID)
    try {
        Copy-Item -LiteralPath $exe -Destination $tmpExe -Force
        $tmpHash = (Get-FileHash -LiteralPath $tmpExe -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($tmpHash -ne $sha) { throw 'Staged exe hash mismatch before replacing stable exe.' }
        Copy-Item -LiteralPath $tmpExe -Destination $stableExe -Force
    } catch {
        throw ("Failed to replace stable exe (is it running/locked?): {0}. Rerun with -SkipTests after closing it." -f $_.Exception.Message)
    } finally {
        Remove-Item -LiteralPath $tmpExe -Force -ErrorAction SilentlyContinue
    }
    $deployedHash = (Get-FileHash -LiteralPath $stableExe -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($deployedHash -ne $sha) { throw 'Deployed stable exe hash mismatch.' }
    $deployedVi = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($stableExe)
    if ($deployedVi.ProductVersion.Trim() -ne $Version) { throw 'Deployed stable exe version mismatch.' }
    Say ("[deploy] stable exe updated: {0} (sha256={1})" -f $stableExe, $deployedHash)

    $readmeSrc = Join-Path $Repo 'README.md'
    if (Test-Path -LiteralPath $readmeSrc) {
        Copy-Item -LiteralPath $readmeSrc -Destination (Join-Path $StableDir 'README.md') -Force
        Say '[deploy] README.md copied'
    }
    $iconSrc = Join-Path $Repo 'assets\icons\app.ico'
    if (Test-Path -LiteralPath $iconSrc) {
        Copy-Item -LiteralPath $iconSrc -Destination (Join-Path $StableDir 'sfx-tools.ico') -Force
        Say '[deploy] sfx-tools.ico copied'
    }
    Write-Text (Join-Path $StableDir 'SHA256SUMS.txt') ("{0}  SFX Tools.exe`n" -f $deployedHash)
    Say '[deploy] SHA256SUMS.txt written'

    $ws = New-Object -ComObject WScript.Shell
    $foundShortcuts = @()
    foreach ($dir in @([Environment]::GetFolderPath('Desktop'), 'C:\Users\Public\Desktop')) {
        if (-not (Test-Path -LiteralPath $dir)) { continue }
        foreach ($file in @(Get-ChildItem -LiteralPath $dir -Filter '*.lnk' -ErrorAction SilentlyContinue)) {
            $lnk = $ws.CreateShortcut($file.FullName)
            $target = $lnk.TargetPath
            if ($target -and ([IO.Path]::GetFileName($target) -ieq 'SFX Tools.exe')) {
                if (($target -ine $stableExe) -or ($lnk.WorkingDirectory -ine $StableDir)) {
                    $lnk.TargetPath = $stableExe
                    $lnk.WorkingDirectory = $StableDir
                    $lnk.Save()
                    Say ("[shortcut] updated {0} -> {1}" -f $file.Name, $stableExe)
                } else {
                    Say ("[shortcut] ok {0} -> {1}" -f $file.Name, $stableExe)
                }
                $foundShortcuts += $file.Name
            }
        }
    }
    if ($foundShortcuts.Count -gt 0) {
        $shortcutSummary = 'ok (' + ($foundShortcuts -join '; ') + ')'
    } else {
        $shortcutSummary = 'not found'
        Say '[shortcut] stable desktop shortcut not found; target not verified'
    }
    $deployStatus = 'updated'
} else {
    Say '[deploy] skipped (-SkipDeploy)'
}

# ---------------------------------------------------------------- git (optional)
$gitStatus = 'skipped (no .git)'
if (Test-Path -LiteralPath (Join-Path $Repo '.git')) {
    if ($GitCommit) {
        Say '[git] committing and tagging ...'
        & git -C $Repo add -A
        if ($LASTEXITCODE -ne 0) { throw 'git add failed.' }
        & git -C $Repo commit -m ("release: v{0}" -f $Version)
        if ($LASTEXITCODE -ne 0) { throw 'git commit failed.' }
        & git -C $Repo tag ("v{0}" -f $Version)
        if ($LASTEXITCODE -ne 0) { throw 'git tag failed.' }
        $commit = (& git -C $Repo rev-parse --short HEAD).Trim()
        $gitStatus = 'committed and tagged v' + $Version + ' (' + $commit + ')'
    } else {
        $gitStatus = 'skipped (pass -GitCommit to commit/tag)'
    }
}
Say ("[git] {0}" -f $gitStatus)

# ---------------------------------------------------------------- summary
Say '===== RELEASE SUMMARY ====='
Say ("version={0}" -f $Version)
Say ("artifact={0}" -f $exe)
Say ("artifact_size={0}" -f $item.Length)
Say ("artifact_mtime={0}" -f $item.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss'))
Say ("artifact_sha256={0}" -f $sha)
Say ("stable_dir={0}" -f $StableDir)
Say ("deploy={0}" -f $deployStatus)
Say ("backup={0}" -f $backupPath)
Say ("shortcuts={0}" -f $shortcutSummary)
Say ("git={0}" -f $gitStatus)
Say ("report={0}" -f $script:ReportPath)

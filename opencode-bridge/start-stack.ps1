<#
.SYNOPSIS
  Start (or stop) the full Agent Office 3D + OpenCode stack with one command.

.DESCRIPTION
  Starts, in order: the Agent Office service (:4317), `opencode serve`
  (:4096), and the OpenCode bridge (integrations/opencode/bridge.mjs).
  The server password printed by `opencode serve` is read from its local log
  file into a variable / the bridge process environment only — it is never
  printed by this script. Logs and the PID state file live in
  %TEMP%\agent-office-stack\ and are removed on -Stop.

  Run it with an execution-policy bypass for this invocation only, e.g.:
    powershell -ExecutionPolicy Bypass -File .\opencode-bridge\start-stack.ps1 -Tui

.PARAMETER Tui
  After the stack is up, open the OpenCode TUI in this terminal, connected to
  the :4096 server, so you can type commands right away.

.PARAMETER NoBrowser
  Do not open the office page in the default browser.

.PARAMETER DryRun
  Only run preflight checks and print the plan; start nothing.

.PARAMETER Stop
  Stop everything this launcher started (per the state file) and remove the
  server log that contains the generated server password.
#>
[CmdletBinding()]
param(
    [switch]$Stop,
    [switch]$Tui,
    [switch]$NoBrowser,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$TempRoot = if ($env:TEMP) { $env:TEMP } else { [System.IO.Path]::GetTempPath() }
$StateDir = Join-Path $TempRoot 'agent-office-stack'
$StateFile = Join-Path $StateDir 'stack-state.json'
$OfficeOut = Join-Path $StateDir 'office.out.log'
$OfficeErr = Join-Path $StateDir 'office.err.log'
$ServeOut = Join-Path $StateDir 'opencode-serve.out.log'
$ServeErr = Join-Path $StateDir 'opencode-serve.err.log'
$BridgeOut = Join-Path $StateDir 'bridge.out.log'
$BridgeErr = Join-Path $StateDir 'bridge.err.log'

function Get-PortOwner([int]$Port) {
    $c = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($c) { return [int]$c.OwningProcess }
    return $null
}

function Test-OfficeHealth {
    try {
        $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 'http://127.0.0.1:4317/api/health'
        if ($r.StatusCode -eq 200) { return ($r.Content | ConvertFrom-Json) }
    } catch { }
    return $null
}

function Save-State($state) {
    New-Item -ItemType Directory -Force -Path $StateDir | Out-Null
    $state | ConvertTo-Json -Depth 3 | Set-Content -Path $StateFile -Encoding UTF8
}

function Stop-Pid([object]$PidValue, [string]$Label) {
    if ($PidValue -and (Get-Process -Id ([int]$PidValue) -ErrorAction SilentlyContinue)) {
        Stop-Process -Id ([int]$PidValue) -Force -ErrorAction SilentlyContinue
        Write-Host "Stopped $Label (PID $PidValue)"
    }
}

function Show-LogTail([string]$Path, [int]$Lines = 8) {
    if (Test-Path $Path) {
        Write-Host "--- $Path (tail) ---"
        Get-Content $Path -Tail $Lines | ForEach-Object { Write-Host $_ }
    }
}

if ($Stop) {
    if (-not (Test-Path $StateFile)) {
        Write-Host 'Tidak ada state file launcher; tidak ada yang perlu dihentikan.'
        return
    }
    $state = Get-Content $StateFile -Raw | ConvertFrom-Json
    Stop-Pid $state.bridgePid 'bridge'
    Stop-Pid $state.servePid 'opencode serve'
    Stop-Pid $state.serveWrapperPid 'opencode serve (wrapper)'
    Stop-Pid $state.officePid 'agent office'
    Stop-Pid $state.officeWrapperPid 'agent office (wrapper)'
    Start-Sleep -Seconds 2
    foreach ($port in @(4317, 4096)) {
        $owner = Get-PortOwner $port
        if ($owner) { Write-Host "WARNING: port $port masih dipakai PID $owner" }
        else { Write-Host "Port $port bebas" }
    }
    # The serve log contains the generated server password: remove it.
    Remove-Item $ServeOut, $ServeErr -ErrorAction SilentlyContinue
    Remove-Item $StateFile -ErrorAction SilentlyContinue
    Write-Host 'Stack launcher berhenti. Log password server sudah dihapus.'
    return
}

# ------------------------------- preflight -----------------------------------
New-Item -ItemType Directory -Force -Path $StateDir | Out-Null
$node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
if (-not $node) { throw 'node.exe tidak ditemukan di PATH. Install Node.js >= 20.19 lalu coba lagi.' }
if (-not (Get-Command opencode.cmd -ErrorAction SilentlyContinue)) {
    throw 'opencode.cmd tidak ditemukan di PATH. Install OpenCode v2 lalu coba lagi.'
}
if (-not (Test-Path (Join-Path $RepoRoot 'node_modules'))) {
    throw 'node_modules belum ada. Jalankan dulu: npm.cmd install lalu npm.cmd run setup -- --skip-hooks'
}
if (-not (Test-Path (Join-Path $RepoRoot 'integrations\opencode\bridge.mjs'))) {
    throw 'integrations/opencode/bridge.mjs tidak ditemukan; jalankan dari clone repo ini.'
}

$existingState = $null
if (Test-Path $StateFile) {
    try { $existingState = Get-Content $StateFile -Raw | ConvertFrom-Json } catch { $existingState = $null }
}
$officeHealth = Test-OfficeHealth
$officeOwner = Get-PortOwner 4317
$serveOwner = Get-PortOwner 4096

if ($DryRun) {
    Write-Host 'DRY RUN — tidak ada proses yang dinyalakan.'
    Write-Host "Repo       : $RepoRoot"
    Write-Host "Node       : $node"
    Write-Host "Log/state  : $StateDir"
    Write-Host "Office     : $(if ($officeHealth) { 'sudah jalan (health OK)' } elseif ($officeOwner) { "port 4317 dipakai PID $officeOwner (bukan Agent Office yang sehat)" } else { 'akan dinyalakan (node scripts/start.mjs --no-open --verbose)' })"
    Write-Host "OpenCode   : $(if ($serveOwner) { "port 4096 sudah dipakai PID $serveOwner (launcher tidak akan mematikannya; butuh OPENCODE_SERVER_PASSWORD di env)" } else { 'akan dinyalakan (opencode serve --hostname 127.0.0.1 --port 4096)' })"
    Write-Host "Bridge     : akan dinyalakan (node integrations/opencode/bridge.mjs)"
    if ($Tui) { Write-Host 'Sesudah stack naik, TUI OpenCode dibuka di terminal ini.' }
    return
}

$state = [ordered]@{
    officeWrapperPid = $null; officePid = $null
    serveWrapperPid = $null; servePid = $null
    bridgePid = $null; startedAt = (Get-Date).ToString('o')
}

# --------------------------------- office ------------------------------------
if ($officeHealth) {
    Write-Host "Agent Office sudah jalan di :4317 (providers: $($officeHealth.providers -join ', ')); memakai yang ada."
} elseif ($officeOwner) {
    throw "Port 4317 dipakai PID $officeOwner tetapi health check Agent Office gagal. Tutup proses itu atau ganti port Agent Office, lalu coba lagi."
} else {
    Remove-Item $OfficeOut, $OfficeErr -ErrorAction SilentlyContinue
    $p = Start-Process -FilePath $node -ArgumentList @('scripts/start.mjs', '--no-open', '--verbose') `
        -WorkingDirectory $RepoRoot -RedirectStandardOutput $OfficeOut -RedirectStandardError $OfficeErr -NoNewWindow -PassThru
    $state.officeWrapperPid = $p.Id
    Save-State $state
    $deadline = (Get-Date).AddSeconds(90)
    $health = $null
    while ((Get-Date) -lt $deadline) {
        $health = Test-OfficeHealth
        if ($health) { break }
        $p.Refresh()
        if ($p.HasExited) { break }
        Start-Sleep -Seconds 1
    }
    if (-not $health) {
        Write-Host 'Agent Office gagal menyala. Log terakhir:'
        Show-LogTail $OfficeOut; Show-LogTail $OfficeErr
        throw 'Agent Office tidak sehat di :4317 (lihat log di atas).'
    }
    $state.officePid = Get-PortOwner 4317
    Save-State $state
    Write-Host "Agent Office jalan di :4317 (wrapper PID $($state.officeWrapperPid), server PID $($state.officePid))."
}

# ------------------------------ opencode serve -------------------------------
$serverPassword = $null
if ($serveOwner) {
    if ($env:OPENCODE_SERVER_PASSWORD.Trim()) {
        $serverPassword = $env:OPENCODE_SERVER_PASSWORD.Trim()
        Write-Host "Port 4096 sudah dipakai PID $serveOwner; memakai password dari OPENCODE_SERVER_PASSWORD."
        # Try to recover the pid from the serve log for -Stop bookkeeping is
        # intentionally skipped: we only stop what this launcher started.
    } else {
        throw "Port 4096 sudah dipakai PID $serveOwner, tetapi OPENCODE_SERVER_PASSWORD belum di-set di terminal ini. Set env itu dulu (dari terminal server aslinya) atau hentikan server tersebut, lalu coba lagi."
    }
} else {
    Remove-Item $ServeOut, $ServeErr -ErrorAction SilentlyContinue
    $p = Start-Process -FilePath 'cmd.exe' -ArgumentList @('/c', 'opencode.cmd', 'serve', '--hostname', '127.0.0.1', '--port', '4096') `
        -WorkingDirectory $RepoRoot -RedirectStandardOutput $ServeOut -RedirectStandardError $ServeErr -NoNewWindow -PassThru
    $state.serveWrapperPid = $p.Id
    Save-State $state
    $deadline = (Get-Date).AddSeconds(30)
    while ((Get-Date) -lt $deadline) {
        if ((Get-PortOwner 4096) -and (Test-Path $ServeOut)) {
            $m = [regex]::Match((Get-Content $ServeOut -Raw -ErrorAction SilentlyContinue), 'server password (\S+)')
            if ($m.Success) { $serverPassword = $m.Groups[1].Value; break }
        }
        $p.Refresh()
        if ($p.HasExited) { break }
        Start-Sleep -Milliseconds 500
    }
    if (-not $serverPassword) {
        Write-Host 'OpenCode serve gagal menyala / password tidak ditemukan. Log terakhir:'
        Show-LogTail $ServeOut; Show-LogTail $ServeErr
        throw 'opencode serve tidak siap di :4096 (lihat log di atas).'
    }
    $state.servePid = Get-PortOwner 4096
    Save-State $state
    Write-Host "OpenCode serve jalan di :4096 (PID $($state.servePid)); password dibaca dari log lokal (tidak dicetak)."
}

# ---------------------------------- bridge -----------------------------------
if ($existingState -and $existingState.bridgePid -and (Get-Process -Id ([int]$existingState.bridgePid) -ErrorAction SilentlyContinue)) {
    Write-Host "Bridge sudah jalan (PID $($existingState.bridgePid)); tidak diduplikasi."
    $state.bridgePid = [int]$existingState.bridgePid
} else {
    $env:OPENCODE_SERVER_PASSWORD = $serverPassword
    $env:OPENCODE_URL = 'http://127.0.0.1:4096'
    Remove-Item $BridgeOut, $BridgeErr -ErrorAction SilentlyContinue
    $bp = Start-Process -FilePath $node -ArgumentList @('integrations/opencode/bridge.mjs') `
        -WorkingDirectory $RepoRoot -RedirectStandardOutput $BridgeOut -RedirectStandardError $BridgeErr -NoNewWindow -PassThru
    $state.bridgePid = $bp.Id
    Save-State $state
    Start-Sleep -Seconds 3
    $bp.Refresh()
    if ($bp.HasExited) {
        Write-Host 'Bridge langsung berhenti. Log terakhir:'
        Show-LogTail $BridgeOut; Show-LogTail $BridgeErr
        throw 'Bridge gagal menyala (lihat log di atas).'
    }
    Write-Host "Bridge jalan (PID $($bp.Id))."
}

if (-not $NoBrowser) {
    Start-Process 'http://127.0.0.1:4317/#/office'
}

Write-Host ''
Write-Host 'Stack siap:'
Write-Host '  Kantor      : http://127.0.0.1:4317/#/office'
Write-Host '  OpenCode    : http://127.0.0.1:4096 (password hanya ada di log lokal, tidak dicetak)'
Write-Host "  Log & state : $StateDir"
Write-Host 'Beri perintah agent dari terminal baru, misalnya:'
Write-Host '  TUI      : opencode.cmd --server http://127.0.0.1:4096   (set OPENCODE_SERVER_PASSWORD dulu, dari log serve lokal)'
Write-Host "  One-shot : opencode.cmd run --server http://opencode:<password-lokal>@127.0.0.1:4096 `"<perintahmu>`""
Write-Host 'Berhenti  : powershell -ExecutionPolicy Bypass -File .\opencode-bridge\start-stack.ps1 -Stop'

if ($Tui) {
    Write-Host ''
    Write-Host 'Membuka TUI OpenCode di terminal ini (keluar dari TUI tidak mematikan stack)…'
    Push-Location $RepoRoot
    try {
        $env:OPENCODE_SERVER_PASSWORD = $serverPassword
        & opencode.cmd --server "http://opencode:${serverPassword}@127.0.0.1:4096"
    } finally {
        Pop-Location
    }
}

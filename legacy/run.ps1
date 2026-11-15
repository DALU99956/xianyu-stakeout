# run.ps1 - Windows Task Scheduler / manual entry (calibrated to ego-browser skill guide v2.2.1)
# Usage:
#   run.ps1              # normal scan round (called by scheduled task)
#   run.ps1 -Login       # manual QR login (phase 1: handOff; re-run to confirm)
#   run.ps1 -Probe       # smoke calibration (TaskSpace/snapshot/evaluate chain)
# NOTE: keep this file pure ASCII. PowerShell 5.1 reads BOM-less UTF-8 as ANSI
#       and garbled Chinese comments will break parsing.
param([switch]$Login, [switch]$Probe)

$ErrorActionPreference = 'Continue'
$root = $PSScriptRoot
Set-Location $root
New-Item -ItemType Directory -Force -Path "$root\logs", "$root\data" | Out-Null

# ---- resolve ego-browser.exe: EGO_BROWSER_PATH > PATH > auto-discover newest version dir ----
$ego = $null
if ($env:EGO_BROWSER_PATH -and (Test-Path $env:EGO_BROWSER_PATH)) { $ego = $env:EGO_BROWSER_PATH }
if (-not $ego) {
    try { $ego = (Get-Command ego-browser -ErrorAction Stop).Source } catch {}
}
if (-not $ego) {
    $ego = Get-ChildItem "C:\Program Files\Citro Labs\ego lite\Application\*\ego-browser.exe" -ErrorAction SilentlyContinue |
        Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
}
if (-not $ego -or -not (Test-Path $ego)) {
    Write-Output "[run.ps1] ego-browser.exe not found. Searched: EGO_BROWSER_PATH, PATH, 'C:\Program Files\Citro Labs\ego lite\Application\'"
    Write-Output "[run.ps1] Install ego lite and open it once, or set EGO_BROWSER_PATH to ego-browser.exe"
    exit 1
}

$script = "monitor.js"
if ($Probe) { $script = "probe-runtime.js" }
elseif ($Login) { $script = "login.js" }
$entry = (Join-Path $root $script) -replace '\\', '/'

# Per ego-browser guide: PowerShell must use a UTF-8 module file + -e import.
# NEVER pipe the file with Get-Content (5.1 corrupts non-ASCII and truncates strings).
& $ego nodejs -e "await import('file:///$entry')"
$code = $LASTEXITCODE

switch ($code) {
    2 { Write-Output "[run.ps1] exit 2: waiting for login/captcha. Finish QR scan in ego lite space 'xianyu-stakeout', then re-run run.ps1 -Login" }
    1 { Write-Output "[run.ps1] exit 1: runtime error, see latest log in logs\" }
    0 { if (-not $Probe -and -not $Login) { Write-Output "[run.ps1] scan round finished" } }
    default { Write-Output "[run.ps1] exit code $code" }
}
exit $code

#requires -Version 5.1
<#
.SYNOPSIS
  Per-user Windows installer for Palka (no administrator rights required).
.DESCRIPTION
  Installs Palka.exe, palka-daemon.exe, and palka.cmd into %LOCALAPPDATA%\Programs\Palka,
  adds it to User PATH, creates a Start Menu shortcut, and optionally enables startup at login.
#>
param(
  [string]$SourceDir = $PSScriptRoot,
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA "Programs\Palka"),
  [switch]$NoAutostart,
  [switch]$NoLaunch
)

$ErrorActionPreference = "Stop"

$DaemonSrc = Join-Path $SourceDir "palka-daemon.exe"
$TraySrc   = Join-Path $SourceDir "Palka.exe"
if (-not (Test-Path $DaemonSrc)) {
  $DistCandidate = Join-Path (Split-Path -Parent $PSScriptRoot) "dist\win-x64"
  if (Test-Path (Join-Path $DistCandidate "palka-daemon.exe")) {
    $SourceDir = $DistCandidate
    $DaemonSrc = Join-Path $SourceDir "palka-daemon.exe"
    $TraySrc   = Join-Path $SourceDir "Palka.exe"
  } else {
    throw "palka-daemon.exe not found in '$SourceDir'. Run scripts\build-win.ps1 first."
  }
}

Write-Host "Stopping running Palka processes (if any)..." -ForegroundColor Cyan
Get-Process -Name "Palka", "palka-daemon" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 500

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
Get-ChildItem -Path $SourceDir | Where-Object { $_.Name -notin @("install.ps1", "uninstall.ps1") } | ForEach-Object {
  Copy-Item -Path $_.FullName -Destination (Join-Path $InstallDir $_.Name) -Recurse -Force
}

$Shim = Join-Path $InstallDir "palka.cmd"
Set-Content -Path $Shim -Value "@echo off`r`n`"%~dp0palka-daemon.exe`" %*`r`n" -Encoding Ascii

# Add to User PATH idempotently
$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
$Parts = @()
if ($UserPath) { $Parts = $UserPath -split ";" | Where-Object { $_.Trim() -ne "" } }
if (-not ($Parts | Where-Object { $_.TrimEnd("\") -ieq $InstallDir.TrimEnd("\") })) {
  $NewPath = ($Parts + $InstallDir) -join ";"
  [Environment]::SetEnvironmentVariable("Path", $NewPath, "User")
  $env:Path = "$env:Path;$InstallDir"
  Write-Host "Added $InstallDir to User PATH."
}

# Start Menu shortcut
$StartMenuDir = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs"
$ShortcutPath = Join-Path $StartMenuDir "Palka.lnk"
$TargetExe = if (Test-Path (Join-Path $InstallDir "Palka.exe")) { Join-Path $InstallDir "Palka.exe" } else { Join-Path $InstallDir "palka-daemon.exe" }
$Wsh = New-Object -ComObject WScript.Shell
$Sc = $Wsh.CreateShortcut($ShortcutPath)
$Sc.TargetPath = $TargetExe
$Sc.WorkingDirectory = $InstallDir
$Sc.Description = "Palka — One door. Every app."
$Sc.IconLocation = "$TargetExe,0"
$Sc.Save()

if (-not $NoAutostart) {
  & (Join-Path $InstallDir "palka-daemon.exe") daemon install
}

Write-Host "`n✓ Palka installed to $InstallDir" -ForegroundColor Green
Write-Host "  CLI: palka help  (open a new terminal if PATH wasn't set before)"

if (-not $NoLaunch) {
  if (Test-Path (Join-Path $InstallDir "Palka.exe")) {
    Start-Process -FilePath (Join-Path $InstallDir "Palka.exe")
  } else {
    Start-Process -FilePath (Join-Path $InstallDir "palka-daemon.exe") -ArgumentList "daemon", "run" -WindowStyle Hidden
  }
}

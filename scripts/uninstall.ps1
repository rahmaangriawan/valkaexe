#requires -Version 5.1
param(
  [switch]$Purge,
  [switch]$Yes
)

$ErrorActionPreference = "Stop"
$InstallDir = Join-Path $env:LOCALAPPDATA "Programs\Palka"
$Daemon = Join-Path $InstallDir "palka-daemon.exe"

if (Test-Path $Daemon) {
  $argsList = @("uninstall")
  if ($Yes) { $argsList += "--yes" }
  if ($Purge) { $argsList += "--purge" } else { $argsList += "--keep-data" }
  & $Daemon @argsList
} else {
  Get-Process -Name "Palka", "palka-daemon" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Remove-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" -Name "Palka" -ErrorAction SilentlyContinue
  Remove-Item (Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Palka.lnk") -Force -ErrorAction SilentlyContinue
  if (Test-Path $InstallDir) { Remove-Item $InstallDir -Recurse -Force }
  if ($Purge) {
    $DataDir = Join-Path $env:APPDATA "Palka"
    if (Test-Path $DataDir) { Remove-Item $DataDir -Recurse -Force }
  }
  Write-Host "✓ Palka uninstalled."
}

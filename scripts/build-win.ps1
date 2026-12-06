#requires -Version 5.1
param(
  [string]$OutDir = "",
  [switch]$SelfContained
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
if (-not $OutDir) { $OutDir = Join-Path $Root "dist\win-x64" }

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

Write-Host "1. Installing JS dependencies..." -ForegroundColor Cyan
Push-Location $Root
try {
  if (Test-Path "node_modules") {
    $item = Get-Item "node_modules" -Force
    if ($item.LinkType) { Remove-Item "node_modules" -Force }
  }
  bun install --ignore-scripts

  Write-Host "2. Building palka-daemon.exe (Windows x64)..." -ForegroundColor Cyan
  $DaemonExe = Join-Path $OutDir "palka-daemon.exe"
  bun build --compile --minify --target=bun-windows-x64 --external cpu-features --outfile $DaemonExe src/main.ts
  if ($LASTEXITCODE -ne 0) { throw "bun build failed with exit code $LASTEXITCODE" }

  Write-Host "3. Publishing Palka.exe (WinForms + WebView2)..." -ForegroundColor Cyan
  $Csproj = Join-Path $Root "shell\windows\Palka.Tray\Palka.Tray.csproj"
  $scFlag = if ($SelfContained) { "true" } else { "false" }
  dotnet publish $Csproj -c Release -r win-x64 "-p:SelfContained=$scFlag" -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -o $OutDir
  if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed with exit code $LASTEXITCODE" }

  Copy-Item (Join-Path $Root "scripts\install.ps1") (Join-Path $OutDir "install.ps1") -Force
  Copy-Item (Join-Path $Root "scripts\uninstall.ps1") (Join-Path $OutDir "uninstall.ps1") -Force
  Set-Content -Path (Join-Path $OutDir "palka.cmd") -Value "@echo off`r`n`"%~dp0palka-daemon.exe`" %*`r`n" -Encoding Ascii

  $ZipPath = Join-Path (Split-Path -Parent $OutDir) "Palka-windows-x64.zip"
  if (Test-Path $ZipPath) { Remove-Item $ZipPath -Force }
  Compress-Archive -Path (Join-Path $OutDir "*") -DestinationPath $ZipPath
  $Hash = (Get-FileHash -Algorithm SHA256 $ZipPath).Hash.ToLower()
  Set-Content -Path "$ZipPath.sha256" -Value "$Hash  $(Split-Path -Leaf $ZipPath)" -Encoding Ascii

  Write-Host "`n✓ Built Windows package: $ZipPath" -ForegroundColor Green
  Write-Host "  SHA-256: $Hash"
} finally {
  Pop-Location
}
